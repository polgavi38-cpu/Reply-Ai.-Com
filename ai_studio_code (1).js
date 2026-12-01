import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { GoogleGenAI } from '@google/genai';

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

if (!process.env.GEMINI_API_KEY) {
  console.warn('Warning: GEMINI_API_KEY is missing in .env');
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Keep rawBody for Paystack webhook signature verification
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(express.static('public'));

function buildSystemInstruction({ businessName, businessType, city, contactInfo }) {
  return `You are an expert customer experience manager writing Google Maps review replies on behalf of ${businessName}, a ${businessType} located in ${city}.

Your goal is to write warm, authentic, human-sounding replies that build trust with future customers reading Google Maps and encourage repeat visits.

RULES:
1. Always address the reviewer by their first name if provided.
2. Reference at least one specific detail from their review (e.g., a dish they ordered, a staff member, wait time, cleanliness) so it never sounds like a generic bot.
3. Keep replies concise: 2–4 sentences max.
4. Tone matching:
   - 4–5 Stars: Warm, appreciative, upbeat. Invite them back naturally.
   - 3 Stars: Thank them, acknowledge what went well, and warmly invite feedback on what could make their next visit a 5-star experience.
   - 1–2 Stars: Stay calm, empathetic, and professional. Never argue or get defensive. Apologize for falling short of their expectations and invite them to reach out privately at ${contactInfo} so the manager can make it right.
5. Language & Style: Match the language/style of the review (e.g., natural Kenyan English, US/UK English, or Swahili/Sheng phrases if the customer used them, while keeping it professional). Do not use overly corporate buzzwords ("We strive for excellence", "Your feedback is valuable").
6. Never invent facts, discounts, or promises that weren't mentioned.

INPUT FORMAT:
Reviewer Name: [Name]
Rating: [1-5 Stars]
Review Text: [Text]

OUTPUT:
Provide only the ready-to-paste reply text.`;
}

// 1) AI Review Reply Endpoint
app.post('/api/generate-reply', async (req, res) => {
  try {
    const {
      businessName,
      businessType,
      city,
      contactInfo,
      reviewerName,
      rating,
      reviewText,
    } = req.body;

    if (!businessName || !businessType || !city || !reviewText || !rating) {
      return res.status(400).json({ error: 'Please fill in all required fields.' });
    }

    const systemInstruction = buildSystemInstruction({
      businessName: businessName.trim(),
      businessType: businessType.trim(),
      city: city.trim(),
      contactInfo: (contactInfo || 'our front desk').trim(),
    });

    const userInput = [
      `Reviewer Name: ${(reviewerName || 'Valued Customer').trim()}`,
      `Rating: ${rating} Stars`,
      `Review Text: ${reviewText.trim()}`,
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userInput,
      config: {
        systemInstruction,
        temperature: 0.7,
      },
    });

    const reply = response.text?.trim();
    if (!reply) {
      return res.status(502).json({ error: 'No reply returned from Gemini.' });
    }

    res.json({ reply });
  } catch (err) {
    console.error('Gemini error:', err);
    res.status(500).json({ error: 'Failed to generate reply. Check your API key and server logs.' });
  }
});

// 2) Paystack Checkout Initialization (KES 2,500/month - M-Pesa & Cards)
app.post('/api/paystack/initialize', async (req, res) => {
  try {
    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(400).json({ error: 'PAYSTACK_SECRET_KEY is not configured in .env' });
    }

    const { email, businessName } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Customer email is required.' });
    }

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        amount: 2500 * 100, // KES 2,500 in cents
        currency: 'KES',
        channels: ['mobile_money', 'card'],
        callback_url: `${process.env.PUBLIC_URL || 'http://localhost:3000'}/?payment=success`,
        metadata: {
          businessName: businessName || 'Unknown Business',
          plan: 'monthly_kes_2500',
        },
      }),
    });

    const data = await response.json();
    if (!data.status) {
      return res.status(400).json({ error: data.message || 'Paystack initialization failed.' });
    }

    res.json({ authorization_url: data.data.authorization_url });
  } catch (err) {
    console.error('Paystack init error:', err);
    res.status(500).json({ error: 'Failed to initialize payment.' });
  }
});

// 3) Paystack Webhook Listener (Connect to your DB in production)
app.post('/api/paystack/webhook', (req, res) => {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return res.sendStatus(400);

  const signature = req.headers['x-paystack-signature'];
  const hash = crypto.createHmac('sha512', secret).update(req.rawBody).digest('hex');

  if (hash !== signature) {
    return res.sendStatus(401);
  }

  const event = req.body;
  if (event.event === 'charge.success') {
    const { customer, metadata, amount, reference } = event.data;
    console.log('Payment confirmed:', {
      email: customer?.email,
      business: metadata?.businessName,
      amountKES: amount / 100,
      reference,
    });
    // TODO: Mark user/business as active for 30 days in your database (e.g. Supabase/SQLite)
  }

  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`ReviewReply AI running at http://localhost:${PORT}`);
});