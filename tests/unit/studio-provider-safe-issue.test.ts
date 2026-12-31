import {expect,it} from 'vitest';
import {readProviderIssue} from '../../studio/provider/issue.js';

it('выдаёт только известную причину и действительный номер HTTP при отказе поставщика',()=>{
  expect(readProviderIssue({kind:'rate',httpStatus:429})).toEqual({kind:'rate',httpStatus:429});
  expect(readProviderIssue({kind:'stream'})).toEqual({kind:'stream'});
  for(const entry of [{kind:'configuration',message:'private'}, {kind:'unknown source'},
    {kind:'access',httpStatus:403,requestId:'private'}, {kind:'rate',httpStatus:200},
    {kind:'authentication',httpStatus:600}, {kind:'request',httpStatus:402.5},{kind:'__proto__'},
    undefined,null,[],1,{},'failed'])expect(readProviderIssue(entry)).toBeUndefined();
});
