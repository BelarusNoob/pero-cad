import { z } from 'zod';

const option = z.object({
  label: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(220),
  recommended: z.boolean().optional(),
}).strict();

export const questionsSchema = z.array(z.object({
  question: z.string().trim().min(1).max(300),
  unit: z.literal('mm').optional(),
  options: z.array(option).min(2).max(4).refine(items =>
    new Set(items.map(item => item.label.toLowerCase())).size === items.length &&
    items.filter(item => item.recommended).length <= 1).optional(),
}).strict()).min(1).max(3);

export type ClarificationQuestion = z.infer<typeof questionsSchema>[number];

export const plannerClarification = z.object({
  kind: z.literal('clarify'),
  message: z.string().trim().min(1).max(300).regex(/[а-яё]/iu),
  questions: questionsSchema.optional(),
}).strict();

export type PlannerClarification = z.infer<typeof plannerClarification>;

export const questionInstructions = [
  'В уточнении сохрани понятный текст вопроса и добавь questions из 1–3 вопросов по-русски.',
  'Для выбора предложи 2–4 подходящих варианта с коротким объяснением последствий каждого.',
  'Пример элемента questions: {"question":"Как открывать фасад?","options":[{"label":"Влево","description":"Петли слева, ручка справа."},{"label":"Вправо","description":"Петли справа, ручка слева."}]}.',
  'Можно отметить один обоснованный вариант recommended=true. Свой ответ доступен автоматически.',
  'Для точного замера задай unit="mm" и опусти options. Одно поле — одно число. Ширину, высоту и глубину спрашивай отдельными вопросами. Не придумывай размеры, факты и отсутствующие в проекте возможности.',
].join(' ');
