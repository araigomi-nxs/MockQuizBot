# Discord PDF Quiz Bot (Groq AI)

A Discord bot that accepts a PDF file and generates a simple multiple-choice quiz using the Groq API (completely free).

## Features

- Slash command: `/quiz`
- Accepts a PDF attachment
- Extracts text from the PDF
- Sends PDF text to Groq AI
- Returns a quiz with multiple-choice questions

## Requirements

- Node.js 18+
- A Discord bot token
- A Groq API key (free, no credit card required)

## Setup

1. Install dependencies:

```bash
npm install
```

2. Copy environment template:

```bash
copy .env.example .env
```

3. Fill in `.env`:

- `DISCORD_BOT_TOKEN`
- `GROQ_API_KEY`
- Optional: `GROQ_MODEL` (default: `mixtral-8x7b-32768`), `MAX_QUESTIONS`, `MAX_PDF_CHARS`, `USE_LOCAL_FALLBACK_ON_ERROR`

4. Run the bot:

```bash
npm start
```

## Discord Bot Settings

In the Discord Developer Portal:

1. Create an application and bot.
2. Enable the **bot** and **applications.commands** scopes for OAuth2 invite URL.
3. Invite bot to your server with permissions to send messages.

## Use

In your Discord server:

```text
/quiz pdf:<your-file.pdf> questions:5
```

The bot will respond with generated quiz content.

## Notes

- Slash command registration may take a short time to propagate globally.
- Very large PDFs are truncated before sending to Groq (controlled by `MAX_PDF_CHARS`).
- If Groq API request fails, the bot can auto-generate a local fallback quiz (toggle with `USE_LOCAL_FALLBACK_ON_ERROR`).
- Groq free tier allows 14,400 requests per day per user.
- **Get your free Groq API key**: https://console.groq.com/keys
