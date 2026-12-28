// 학교에 가지 않는 날 (주말, 공휴일, 대체공휴일)
//
// 「관공서의 공휴일에 관한 규정」의 규칙으로 계산합니다. 2026년부터 공휴일이 된 노동절과 제헌절도 들어 있습니다.
// 선거일이나 임시공휴일처럼 그때그때 정해지는 날은 server_settings의 extra_holidays에 적습니다.

// 음력 명절의 양력 날짜: [설날, 부처님오신날, 추석]
const LUNAR: Record<number, [string, string, string]> = {
  2026: ["02-17", "05-24", "09-25"],
  2027: ["02-07", "05-13", "09-15"],
  2028: ["01-27", "05-02", "10-03"],
  2029: ["02-13", "05-20", "09-22"],
  2030: ["02-03", "05-09", "09-12"],
  2031: ["01-23", "05-28", "10-01"],
  2032: ["02-11", "05-16", "09-19"],
  2033: ["01-31", "05-06", "09-08"],
  2034: ["02-19", "05-25", "09-27"],
  2035: ["02-08", "05-15", "09-16"],
  2036: ["01-28", "05-03", "10-04"],
  2037: ["02-15", "05-22", "09-24"],
  2038: ["02-04", "05-11", "09-13"],
  2039: ["01-24", "04-30", "10-02"],
  2040: ["02-12", "05-18", "09-21"],
};

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const isWeekend = (date: string) => weekday(date) === 0 || weekday(date) === 6;
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** 그해의 공휴일과 대체공휴일 (YYYY-MM-DD) */
export function publicHolidays(year: number): Set<string> {
  const day = (monthDay: string) => `${year}-${monthDay}`;
  const lunar = LUNAR[year];
  // 토·일요일과 겹치면 대체공휴일이 생기는 날
  const single = ["03-01", "05-01", "05-05", "07-17", "08-15", "10-03", "10-09", "12-25"]
    .concat(lunar ? [lunar[1]] : []).map(day).sort();
  // 설날·추석은 앞뒤 하루씩 사흘이고, 일요일과 겹칠 때 대체공휴일이 생깁니다.
  const festivals = lunar ? [lunar[0], lunar[2]].map((value) => [-1, 0, 1].map((n) => addDays(day(value), n))) : [];
  const holidays = new Set([day("01-01"), day("06-06"), ...single, ...festivals.flat()]);

  const substitutes: string[] = []; // 대체공휴일은 이 날짜 다음의 첫 평일입니다.
  for (const days of festivals) {
    if (days.some((date) => weekday(date) === 0 || single.includes(date))) substitutes.push(days[2]);
  }
  new Set(single).forEach((date) => {
    if (festivals.flat().includes(date)) return; // 위에서 이미 셌습니다.
    if (isWeekend(date) || single.filter((other) => other === date).length > 1) substitutes.push(date);
  });
  for (const base of substitutes.sort()) {
    let date = addDays(base, 1);
    while (isWeekend(date) || holidays.has(date)) date = addDays(date, 1);
    holidays.add(date);
  }
  return holidays;
}

/** extra: 쉼표나 줄바꿈으로 나눈 추가 휴일 (예: 2028-04-12, 2027-05-04) */
export function isSchoolDay(date: string, extra = ""): boolean {
  return !isWeekend(date) && !publicHolidays(Number(date.slice(0, 4))).has(date) && !extra.includes(date);
}
