#!/usr/bin/env node
/* test:native — мутационные проверки в реальном БАЗИС-Мебельщике.
 * Без Windows GUI-стенда с лицензией запускать нечего: тестовая средой не
 * обнаружена. По ТЗ 25: команда НЕ может молча вернуть 0. */
import { platform } from 'node:os';

const isWindows = platform() === 'win32';
// Даже на Windows: БАЗИС-Мебельщик и его скриптовый API не доступны процессу
// node напрямую — исполнение возможно только внутри хоста БАЗИС.
console.error('test:native: BLOCKED_EXTERNAL');
console.error('Причина: нет запущенного лицензированного БАЗИС-Мебельщика');
console.error('(native API живёт в GUI-процессе БАЗИС, а не в node).');
console.error('Действия: на стенде с БАЗИС выполните agent/dist/bazis-ai-agent.js,');
console.error('затем прогоните калибровку (agent/calibration) и контрольный шкаф BF-001.');
process.exit(2);
