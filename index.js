require('dotenv').config();
const express = require('express');
const axios = require('axios');
const admin = require('firebase-admin');

const app = express();
app.use(express.json());

// Initialize Firebase Admin
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();
console.log('Firebase Firestore Connected');

// Helper: Send WhatsApp Message via Meta Cloud API
async function sendWhatsAppMessage(to, text) {
  await axios.post(
    `https://facebook.com{process.env.PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text }
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      }
    }
  );
}

// Helper: Generate Paystack Payment Link (Supports Mobile Money & Card)
async function createPaystackLink(email, amountGHS, reference) {
  const response = await axios.post(
    'https://paystack.co',
    {
      email,
      amount: amountGHS * 100, // Paystack expects Pesewas (GHS * 100)
      currency: 'GHS',
      reference,
      channels: ['mobile_money', 'card']
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json'
      }
    }
  );
  return response.data.data.authorization_url;
}

// Health Check Route
app.get('/', (req, res) => {
  res.send('WhatsApp Automation Server with Firebase is Live!');
});

// 1. META WEBHOOK VERIFICATION
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// 2. INCOMING WHATSAPP MESSAGES & WORKFLOW LOGIC
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    const message = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!message || message.type !== 'text') return;

    const from = message.from;
    const userText = message.text.body.trim();

    // Order Trigger: Customer replies "BUY [item]"
    if (userText.toUpperCase().startsWith('BUY')) {
      const item = userText.replace(/buy/i, '').trim() || 'Featured Item';
      const priceGHS = 250;
      const reference = `ORD_${Date.now()}_${from.slice(-4)}`;

      // Save pending order in Firestore under 'orders' collection
      await db.collection('orders').doc(reference).set({
        customerPhone: from,
        item,
        amountGHS: priceGHS,
        paystackReference: reference,
        status: 'PENDING',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const paymentUrl = await createPaystackLink(`${from}@customer.gh`, priceGHS, reference);

      await sendWhatsAppMessage(
        from,
        `Order created for *${item}* (GH₵ ${priceGHS}).\n\nTap below to pay via MTN MoMo, Telecel Cash, or Card:\n${paymentUrl}`
      );
      return;
    }

    // Default: Route general questions to OpenRouter AI
    const aiResponse = await axios.post(
      'https://openrouter.ai',
      {
        model: 'openai/gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'You are a helpful sales assistant for a shop in Ghana. Keep answers short. Tell customers to reply "BUY [item name]" when ready to order.'
          },
          { role: 'user', content: userText }
        ]
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const replyText = aiResponse.data.choices[0].message.content;
    await sendWhatsAppMessage(from, replyText);

  } catch (error) {
    console.error('Webhook Error:', error.response?.data || error.message);
  }
});

// 3. PAYSTACK PAYMENT CONFIRMATION WEBHOOK
app.post('/paystack-webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    const event = req.body;
    if (event.event === 'charge.success') {
      const reference = event.data.reference;
      const orderRef = db.collection('orders').doc(reference);
      const orderDoc = await orderRef.get();

      if (orderDoc.exists && orderDoc.data().status === 'PENDING') {
        const order = orderDoc.data();
        await orderRef.update({ status: 'PAID' });

        await sendWhatsAppMessage(
          order.customerPhone,
          `✅ *Payment Confirmed!*\n\nReceipt: ${reference}\nItem: ${order.item}\nAmount Paid: GH₵ ${order.amountGHS}\n\nWe are preparing your delivery now!`
        );
      }
    }
  } catch (error) {
    console.error('Paystack Webhook Error:', error.message);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
