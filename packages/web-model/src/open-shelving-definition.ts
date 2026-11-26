import { z } from 'zod';

const proportion = z.number().finite().min(0).max(1);
export const openShelvingSchema = z.object({
  rows: z.array(z.object({
    /** Lower boundary in the unobstructed opening, measured downwards from the top. */
    bottom: proportion, dividers: z.array(proportion).max(60),
  })).min(1).max(40),
  sideFraction: proportion.max(.22), endFraction: proportion.max(.22), bottomFraction: proportion.max(.22).optional(),
  verticalFraction: proportion.max(.15), shelfFraction: proportion.max(.15),
  baseFraction: proportion.max(.25), baseSetbackFraction:proportion.max(.35).optional(),
  back: z.boolean(), backObserved:z.boolean().optional(),
  tone: z.enum(['dark','light-wood','natural-wood','white','other']),
}).superRefine((s,ctx)=>{
  if(s.rows.at(-1)?.bottom!==1||s.rows.some((r,i)=>r.bottom<=(s.rows[i-1]?.bottom??0)||
    r.dividers.some((v,n)=>v<=(r.dividers[n-1]??0)||v>=1)))ctx.addIssue({code:'custom',message:'Ячейки должны лежать внутри своих рядов по порядку.'});
});
export type OpenShelving = z.infer<typeof openShelvingSchema>;
