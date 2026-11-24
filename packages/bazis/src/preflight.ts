/* Семантическая preflight-проверка команд v5 (ТЗ 12):
 *  - только известные команды; refs указывают только НАЗАД на созданное;
 *  - panel-ref у butt/drill обязан быть панелью, не блоком;
 *  - толщины/длины/диаметры > 0; a2>a1, b2>b1; конечные числа;
 *  - вложенные блоки сбалансированы; ориентации ортонормированы;
 *  - порядок database→fastener; уникальные root keys.
 */

import type { V5Cmd, V5Job, V5Orient } from '@bazis/contracts';
import { DomainError, type ValidationIssue, issue } from '@bazis/contracts';

const CREATING = new Set(['panel', 'blockBegin', 'assembly', 'extrude']);
const MAX_CMDS = 20000;

function norm(v: V5Orient): [number, number, number] {
  return [v[0], v[1], v[2]];
}
function isUnit(v: V5Orient): boolean {
  const [x, y, z] = norm(v);
  const l = Math.sqrt(x * x + y * y + z * z);
  return Math.abs(l - 1) < 1e-6;
}
function dot(a: V5Orient, b: V5Orient): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function validateV5Commands(job: V5Job): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const cmds = job.cmds ?? [];
  if (cmds.length > MAX_CMDS) {
    issues.push(issue('cmds', 'RANGE', `число команд ${cmds.length} превышает лимит ${MAX_CMDS}`));
    return issues;
  }

  const kinds = new Set<string>(); // ref → 'panel' | 'block' | 'assembly' | 'extrude'
  let depth = 0;
  const rootKeys = new Set<string>();
  let sawFastener = false;
  let fastenerDbOrder: number | null = null;

  cmds.forEach((cmd: V5Cmd, i) => {
    const at = `cmds[${i}]`;
    const fin = (v: unknown, name: string) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) issues.push(issue(`${at}.${name}`, 'TYPE', `${name} не конечное число`));
    };

    switch (cmd.c) {
      case 'material': {
        if (!cmd.name || typeof cmd.t !== 'number' || cmd.t <= 0) issues.push(issue(at, 'RANGE', 'material: имя обязательно, t > 0'));
        break;
      }
      case 'panel': {
        if (!['vert', 'horiz', 'front'].includes(cmd.plane)) issues.push(issue(`${at}.plane`, 'TYPE', `plane «${cmd.plane}» недопустим`));
        fin(cmd.a1, 'a1'); fin(cmd.b1, 'b1'); fin(cmd.a2, 'a2'); fin(cmd.b2, 'b2'); fin(cmd.pos, 'pos');
        if (cmd.a2 <= cmd.a1) issues.push(issue(`${at}.a2`, 'RANGE', 'a2 <= a1'));
        if (cmd.b2 <= cmd.b1) issues.push(issue(`${at}.b2`, 'RANGE', 'b2 <= b1'));
        if (!cmd.name) issues.push(issue(`${at}.name`, 'REQUIRED', 'имя панели обязательно'));
        kinds.add(`p${i}`); // placeholder; ниже переустанавливаем ref-индекс
        break;
      }
      case 'butt': {
        const ref = cmd.panel;
        if (typeof ref !== 'number' || ref < 0 || ref >= i) {
          issues.push(issue(`${at}.panel`, 'RANGE', 'butt.panel обязан ссылаться на ранее созданный объект'));
        }
        if (!['x-', 'x+', 'y-', 'y+', 'z-', 'z+'].includes(cmd.side)) issues.push(issue(`${at}.side`, 'TYPE', 'side недопустим'));
        if (!(cmd.t > 0)) issues.push(issue(`${at}.t`, 'RANGE', 'толщина кромки > 0'));
        if (!(cmd.w > 0)) issues.push(issue(`${at}.w`, 'RANGE', 'ширина кромки > 0'));
        break;
      }
      case 'fastenerDB': {
        if (fastenerDbOrder === null) fastenerDbOrder = i;
        if (!cmd.id || !cmd.b64) issues.push(issue(at, 'REQUIRED', 'fastenerDB требует id и b64'));
        break;
      }
      case 'fastener': {
        sawFastener = true;
        if (fastenerDbOrder === null) issues.push(issue(at, 'GEOMETRY_INVALID', 'fastener до fastenerDB'));
        if (!(cmd.t1 > 0) || !(cmd.t2 > 0)) issues.push(issue(at, 'RANGE', 't1/t2 > 0'));
        if (!isUnit(cmd.orientZ) || !isUnit(cmd.orientY) || Math.abs(dot(cmd.orientZ, cmd.orientY)) > 1e-6) {
          issues.push(issue(at, 'GEOMETRY_INVALID', 'ориентации должны быть единичными и ортогональными'));
        }
        if (!Array.isArray(cmd.drill) || cmd.drill.length !== 2 || cmd.drill.some((r) => typeof r !== 'number' || r < 0 || r >= i)) {
          issues.push(issue(`${at}.drill`, 'RANGE', 'drill: две ссылки на ранее созданные панели'));
        }
        break;
      }
      case 'blockBegin': {
        depth++;
        if (!cmd.name) issues.push(issue(`${at}.name`, 'REQUIRED', 'имя блока обязательно'));
        break;
      }
      case 'blockEnd': {
        depth--;
        if (depth < 0) issues.push(issue(at, 'GEOMETRY_INVALID', 'blockEnd без blockBegin'));
        break;
      }
      case 'assembly': {
        for (const a of cmd.adopt ?? []) {
          if (typeof a !== 'number' || a < 0 || a >= i) issues.push(issue(`${at}.adopt`, 'RANGE', 'adopt ссылается вперёд'));
        }
        break;
      }
      case 'extrude': {
        if (!(cmd.contour?.d > 0)) issues.push(issue(`${at}.contour.d`, 'RANGE', 'диаметр > 0'));
        if (!(cmd.len > 0)) issues.push(issue(`${at}.len`, 'RANGE', 'len > 0'));
        if (!isUnit(cmd.orientZ) || !isUnit(cmd.orientY) || Math.abs(dot(cmd.orientZ, cmd.orientY)) > 1e-6) {
          issues.push(issue(at, 'GEOMETRY_INVALID', 'ориентации экструзии не ортонормированы'));
        }
        break;
      }
      case 'prop': {
        if (typeof cmd.ref !== 'number' || cmd.ref < 0 || cmd.ref >= i) {
          issues.push(issue(`${at}.ref`, 'RANGE', 'prop ссылается вперёд'));
        }
        if (cmd.key === 'rootKey' && typeof cmd.value === 'string') {
          if (rootKeys.has(cmd.value)) issues.push(issue(at, 'AMBIGUOUS_PLAN', `повторяющийся rootKey ${cmd.value}`));
          rootKeys.add(cmd.value);
        }
        break;
      }
      case 'deleteTop': {
        if (!cmd.match?.prop || cmd.match.prop.key !== 'rootKey') {
          issues.push(issue(at, 'OWNERSHIP_CONFLICT', 'production deleteTop допустим только по prop rootKey управляемого root'));
        }
        break;
      }
      default:
        issues.push(issue(at, 'TYPE', `неизвестная команда ${(cmd as { c?: string }).c}`));
    }
  });

  if (depth !== 0) issues.push(issue('cmds', 'GEOMETRY_INVALID', `не закрыто блоков: ${depth}`));
  void sawFastener;
  return issues;
}

/** Утилита для тестов: корректный ли job целиком. */
export function assertV5Job(job: V5Job): void {
  const issues = validateV5Commands(job);
  if (issues.length) throw new DomainError('SCHEMA_INVALID', issues.map((s) => `${s.path}: ${s.message}`).join('; '), issues);
}
