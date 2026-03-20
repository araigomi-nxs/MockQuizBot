require("dotenv").config();

// Polyfill for DOM APIs required by pdf-parse
if (typeof global !== 'undefined' && !global.DOMMatrix) {
  const { createCanvas } = require('canvas');
  // Set up minimal DOM environment
  global.DOMMatrix = class DOMMatrix {
    constructor() {}
    multiply() { return this; }
    inverse() { return this; }
  };
}

const axios = require("axios");
const { PDFParse } = require("pdf-parse");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  SlashCommandBuilder,
  REST,
  Routes,
} = require("discord.js");

const REQUIRED_ENV = ["DISCORD_BOT_TOKEN", "GROQ_API_KEY"];

for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.1-8b-instant";
const GROQ_FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || "llama-3.3-70b-versatile";
const MAX_QUESTIONS = Number(process.env.MAX_QUESTIONS || 5);
const MAX_PDF_CHARS = Number(process.env.MAX_PDF_CHARS || 12000);

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const userCorrectCount = new Map();
const quizSessions = new Map();

const quizCommand = new SlashCommandBuilder()
  .setName("quiz")
  .setDescription("Upload a PDF and generate a simple quiz")
  .addAttachmentOption((option) =>
    option
      .setName("pdf")
      .setDescription("The PDF file to analyze")
      .setRequired(true)
  )
  .addIntegerOption((option) =>
    option
      .setName("questions")
      .setDescription("Number of quiz questions")
      .setMinValue(1)
      .setMaxValue(20)
      .setRequired(false)
  );

const scoreCommand = new SlashCommandBuilder()
  .setName("score")
  .setDescription("View your total number of correct quiz answers");

async function registerCommands(appId) {
  const rest = new REST({ version: "10" }).setToken(DISCORD_BOT_TOKEN);

  await rest.put(Routes.applicationCommands(appId), {
    body: [quizCommand.toJSON(), scoreCommand.toJSON()],
  });

  console.log("Slash commands /quiz and /score registered.");
}

function validatePdfAttachment(attachment) {
  const contentType = attachment.contentType || "";
  const name = attachment.name || "";
  return contentType.includes("pdf") || name.toLowerCase().endsWith(".pdf");
}

async function readPdfText(attachmentUrl) {
  const response = await axios.get(attachmentUrl, {
    responseType: "arraybuffer",
    timeout: 30000,
  });

  const parser = new PDFParse({ data: Buffer.from(response.data) });

  try {
    const data = await parser.getText();
    return (data.text || "").replace(/\s+/g, " ").trim();
  } finally {
    await parser.destroy();
  }
}

function buildPrompt(pdfText, questionCount) {
  return [
    "You are a quiz generator.",
    `Create exactly ${questionCount} multiple-choice questions based on the provided PDF text.`,
    "Use simple wording.",
    "Questions must test meaningful concepts, facts, definitions, causes/effects, or examples from the document.",
    "Do not generate meta questions like 'Which statement appears in the PDF?'.",
    "Ignore non-content text such as table of contents, navigation labels, page numbers, headers, footers, copyright notices, and repeated boilerplate.",
    "Each question must include 4 options and one correct answer index (0-based).",
    "Return JSON only, with this exact structure:",
    JSON.stringify(
      {
        title: "Short quiz title",
        questions: [
          {
            question: "Question text",
            options: ["A", "B", "C", "D"],
            answerIndex: 0,
          },
        ],
      },
      null,
      2
    ),
    "Do not wrap JSON in markdown.",
    "PDF text:",
    pdfText,
  ].join("\n\n");
}

function parseQuizJson(modelOutput) {
  const cleaned = modelOutput
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error("Model did not return valid JSON.");
    }
    return JSON.parse(match[0]);
  }
}

function normalizeQuiz(quiz, fallbackCount) {
  const normalized = {
    title: typeof quiz?.title === "string" ? quiz.title : "Generated Quiz",
    questions: Array.isArray(quiz?.questions) ? quiz.questions : [],
  };

  const cleanedQuestions = normalized.questions
    .map((q) => {
      const options = Array.isArray(q?.options)
        ? q.options.filter((opt) => typeof opt === "string").slice(0, 4)
        : [];

      const answerIndex = Number.isInteger(q?.answerIndex) ? q.answerIndex : 0;

      if (typeof q?.question !== "string" || options.length < 2) {
        return null;
      }

      return {
        question: q.question,
        options,
        answerIndex: Math.min(Math.max(answerIndex, 0), options.length - 1),
      };
    })
    .filter(Boolean)
    .slice(0, fallbackCount);

  if (cleanedQuestions.length === 0) {
    throw new Error("Quiz format was invalid. The model response did not include usable questions.");
  }

  return {
    title: normalized.title,
    questions: cleanedQuestions,
  };
}

function getErrorDetails(error) {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const apiMessage =
      error.response?.data?.error?.message ||
      error.response?.data?.message ||
      error.message;

    if (status === 401) {
      return "Groq rejected the API key (401 Unauthorized).";
    }
    if (status === 429) {
      return "Groq rate limit reached (429). Please retry shortly.";
    }
    if (status === 400) {
      return `Groq request was invalid (400): ${apiMessage}`;
    }
    if (status) {
      return `Groq request failed (${status}): ${apiMessage}`;
    }

    return `Network/API error: ${apiMessage}`;
  }

  return error?.message || "Unknown error";
}

async function requestGroqQuiz(prompt, model) {
  const response = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      model,
      messages: [
        {
          role: "system",
          content:
            "You generate valid JSON quizzes only. No extra keys. No markdown formatting.",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
      temperature: 0.3,
    },
    {
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      timeout: 60000,
    }
  );

  const content = response.data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("Groq API returned an empty response.");
  }

  return content;
}

function createQuizSession(quiz, ownerId) {
  const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  quizSessions.set(sessionId, {
    ownerId,
    quiz,
    answeredByUser: new Map(),
    currentQuestionIndex: 0,
    messageId: null,
    channelId: null,
    answerKeyPosted: false,
    createdAt: Date.now(),
  });
  return sessionId;
}

function getUserScore(userId) {
  return userCorrectCount.get(userId) || 0;
}

function incrementUserScore(userId) {
  const next = getUserScore(userId) + 1;
  userCorrectCount.set(userId, next);
  return next;
}

function trimLine(text, maxLen = 140) {
  if (!text) {
    return "";
  }
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}...` : text;
}

function buildQuestionPageEmbed(session, quizId) {
  const quiz = session.quiz;
  const index = session.currentQuestionIndex;
  const question = quiz.questions[index];

  if (!question) {
    return new EmbedBuilder()
      .setTitle(quiz.title || "Generated Quiz")
      .setDescription(
        `Quiz ID: **${quizId}**\nThis quiz is complete. Use /score to see your total correct answers.`
      )
      .setColor(0x2ecc71)
      .setFooter({ text: `Completed ${quiz.questions.length}/${quiz.questions.length}` });
  }

  const options = (question.options || [])
    .map((option, optionIndex) => {
      const letter = String.fromCharCode(65 + optionIndex);
      return `${letter}) ${trimLine(option, 120)}`;
    })
    .join("\n\n");

  const embed = new EmbedBuilder()
    .setTitle(quiz.title || "Generated Quiz")
    .setDescription(
      `Quiz ID: **${quizId}**\nAnswer with the buttons below. After an answer, this message moves to the next question.`
    )
    .setColor(0x1f8b4c)
    .addFields(
      { name: `Question ${index + 1}`, value: trimLine(question.question, 220), inline: false },
      { name: "Options", value: options || "No options", inline: false }
    )
    .setFooter({ text: `Question ${index + 1}/${quiz.questions.length}` });

  return embed;
}

function buildAnswerButtons(sessionId, question) {
  const row = new ActionRowBuilder();
  const optionCount = Math.min((question.options || []).length, 4);
  const questionIndex = Number(question._questionIndex || 0);

  for (let i = 0; i < optionCount; i += 1) {
    const letter = String.fromCharCode(65 + i);
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`quizanswer:${sessionId}:${questionIndex}:${i}`)
        .setLabel(letter)
        .setStyle(ButtonStyle.Primary)
    );
  }

  return row;
}

function buildAnswerKeyEmbeds(quiz, quizId) {
  const embeds = [];
  const questionsPerEmbed = 8;
  const totalPages = Math.ceil(quiz.questions.length / questionsPerEmbed);

  for (let page = 0; page < totalPages; page += 1) {
    const start = page * questionsPerEmbed;
    const end = Math.min(start + questionsPerEmbed, quiz.questions.length);

    const embed = new EmbedBuilder()
      .setTitle(`${quiz.title || "Generated Quiz"} - Answer Key`)
      .setDescription(`Quiz ID: **${quizId}**`)
      .setColor(0x9b59b6)
      .setFooter({ text: `Answer Key ${page + 1}/${totalPages}` });

    for (let i = start; i < end; i += 1) {
      const question = quiz.questions[i];
      const answerIndex = Number(question.answerIndex || 0);
      const answerLetter = String.fromCharCode(65 + answerIndex);
      const answerText = question.options?.[answerIndex] || "N/A";

      embed.addFields({
        name: `${i + 1}. ${trimLine(question.question, 90)}`,
        value: `Answer: **${answerLetter}) ${trimLine(answerText, 140)}**`,
        inline: false,
      });
    }

    embeds.push(embed);
  }

  return embeds;
}

function pruneOldSessions(maxAgeMs = 60 * 60 * 1000) {
  const now = Date.now();
  for (const [sessionId, session] of quizSessions.entries()) {
    if (now - session.createdAt > maxAgeMs) {
      quizSessions.delete(sessionId);
    }
  }
}

async function generateQuizFromText(pdfText, questionCount) {
  const prompt = buildPrompt(pdfText.slice(0, MAX_PDF_CHARS), questionCount);

  let content;
  try {
    content = await requestGroqQuiz(prompt, GROQ_MODEL);
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const shouldRetryWithFallback =
      (status === 400 || status === 404) && GROQ_FALLBACK_MODEL !== GROQ_MODEL;

    if (!shouldRetryWithFallback) {
      throw error;
    }

    content = await requestGroqQuiz(prompt, GROQ_FALLBACK_MODEL);
  }

  const parsed = parseQuizJson(content);
  return normalizeQuiz(parsed, questionCount);
}

async function sendQuizEmbed(interaction, quiz) {
  const sessionId = createQuizSession(quiz, interaction.user.id);
  const session = quizSessions.get(sessionId);
  const firstQuestion = {
    ...session.quiz.questions[session.currentQuestionIndex],
    _questionIndex: session.currentQuestionIndex,
  };
  const embed = buildQuestionPageEmbed(session, sessionId);
  const row = buildAnswerButtons(sessionId, firstQuestion);

  const message = await interaction.editReply({ embeds: [embed], components: [row] });
  session.messageId = message.id;
  session.channelId = message.channelId;
}

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);

  try {
    await registerCommands(client.user.id);
  } catch (error) {
    console.error("Failed to register slash commands:", error.message);
  }
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isButton()) {
    if (!interaction.customId.startsWith("quizanswer:")) {
      return;
    }

    const [, sessionId, questionIndexRaw, optionIndexRaw] = interaction.customId.split(":");
    const clickedQuestionIndex = Number(questionIndexRaw);
    const optionIndex = Number(optionIndexRaw);
    const session = quizSessions.get(sessionId);

    if (!session) {
      await interaction.reply({
        content: "This quiz session has expired. Please generate a new quiz with /quiz.",
        ephemeral: true,
      });
      return;
    }

    const questionIndex = session.currentQuestionIndex;
    const question = session.quiz.questions[questionIndex];

    if (clickedQuestionIndex !== questionIndex) {
      await interaction.reply({
        content: "That question page has already moved. Please answer on the current page.",
        ephemeral: true,
      });
      return;
    }

    if (!question) {
      await interaction.reply({
        content: "This quiz is already complete.",
        ephemeral: true,
      });
      return;
    }

    let answeredSet = session.answeredByUser.get(interaction.user.id);
    if (!answeredSet) {
      answeredSet = new Set();
      session.answeredByUser.set(interaction.user.id, answeredSet);
    }

    if (answeredSet.has(questionIndex)) {
      await interaction.reply({
        content: `You already answered question ${questionIndex + 1}. Current score: ${getUserScore(interaction.user.id)}`,
        ephemeral: true,
      });
      return;
    }

    answeredSet.add(questionIndex);
    const isCorrect = optionIndex === question.answerIndex;

    await interaction.deferUpdate();

    if (isCorrect) {
      const score = incrementUserScore(interaction.user.id);
      await interaction.followUp({
        content: `Correct. Total correct answers: ${score}`,
        ephemeral: true,
      });
    } else {
      const answerLetter = String.fromCharCode(65 + question.answerIndex);
      await interaction.followUp({
        content: `Not correct. The right answer was ${answerLetter}. Total correct answers: ${getUserScore(interaction.user.id)}`,
        ephemeral: true,
      });
    }

    session.currentQuestionIndex += 1;

    if (session.currentQuestionIndex >= session.quiz.questions.length) {
      const completedEmbed = buildQuestionPageEmbed(session, sessionId);
      await interaction.message.edit({ embeds: [completedEmbed], components: [] });

      if (!session.answerKeyPosted) {
        session.answerKeyPosted = true;
        const answerKeyEmbeds = buildAnswerKeyEmbeds(session.quiz, sessionId);
        for (const embed of answerKeyEmbeds) {
          await interaction.followUp({ embeds: [embed] });
        }
      }

      return;
    }

    const nextQuestion = {
      ...session.quiz.questions[session.currentQuestionIndex],
      _questionIndex: session.currentQuestionIndex,
    };
    const nextEmbed = buildQuestionPageEmbed(session, sessionId);
    const nextRow = buildAnswerButtons(sessionId, nextQuestion);
    await interaction.message.edit({ embeds: [nextEmbed], components: [nextRow] });
    return;
  }

  if (!interaction.isChatInputCommand()) {
    return;
  }

  if (interaction.commandName === "score") {
    const scoreEmbed = new EmbedBuilder()
      .setTitle("Quiz Score")
      .setDescription(`Total correct answers: **${getUserScore(interaction.user.id)}**`)
      .setColor(0xf1c40f);

    await interaction.reply({ embeds: [scoreEmbed], ephemeral: true });
    return;
  }

  if (interaction.commandName !== "quiz") {
    return;
  }

  await interaction.deferReply();

  try {
    pruneOldSessions();
    const attachment = interaction.options.getAttachment("pdf", true);
    const questionCount =
      interaction.options.getInteger("questions") || MAX_QUESTIONS;

    if (!validatePdfAttachment(attachment)) {
      await interaction.editReply("Please upload a valid PDF file.");
      return;
    }

    const pdfText = await readPdfText(attachment.url);
    if (!pdfText) {
      await interaction.editReply("I could not extract readable text from that PDF.");
      return;
    }

    const quiz = await generateQuizFromText(pdfText, questionCount);

    await sendQuizEmbed(interaction, quiz);
  } catch (error) {
    const details = getErrorDetails(error);
    console.error("Failed to generate quiz:", details, error);
    await interaction.editReply(
      `Quiz generation failed: ${details}`.slice(0, 1900)
    );
  }
});

client.login(DISCORD_BOT_TOKEN);
