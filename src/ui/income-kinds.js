export const MANUAL_KINDS = [
  { value: 'bonus', label: 'Премия', taxable: true },
  { value: 'side_job', label: 'Подработка', taxable: true },
  { value: 'gift', label: 'Подарок', taxable: false },
];

export function manualIncomeTitle(kind) {
  return MANUAL_KINDS.find(item => item.value === kind)?.label ?? 'Разовая выплата';
}
