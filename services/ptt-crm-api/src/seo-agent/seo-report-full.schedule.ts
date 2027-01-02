import { saigonDate } from './seo-gsc';

/** True when today in Asia/Saigon is one of the first three weekdays of the month. Holidays are not excluded. */
export function isFirstThreeWeekdaysOfMonth(now = new Date()): boolean {
  const today = saigonDate(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const day = Number(today.slice(8, 10));
  const weekdays: number[] = [];
  for (let date = 1; date <= 10 && weekdays.length < 3; date += 1) {
    const weekday = new Date(Date.UTC(year, month - 1, date, 12)).getUTCDay();
    if (weekday >= 1 && weekday <= 5) weekdays.push(date);
  }
  return weekdays.includes(day);
}
