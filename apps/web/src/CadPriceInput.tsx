import { NumberInput } from '@mantine/core';

export function CadPriceInput({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return <NumberInput label="Сумма, BYN" value={value} onValueChange={(next, source) => {
    if (source.source === 'event') onChange(next.value);
  }} disabled={disabled} hideControls allowNegative={false} withKeyboardEvents={false} clampBehavior="none"
  inputMode="decimal" decimalScale={2} decimalSeparator="," allowedDecimalSeparators={['.', ',']} valueIsNumericString
  isAllowed={({ value }) => /^\d{0,10}(?:\.\d{0,2})?$/u.test(value)} />;
}
