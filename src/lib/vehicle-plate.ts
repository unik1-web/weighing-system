const PLATE_LETTERS = 'АВЕКМНОРСТУХ';

const LATIN_TO_CYRILLIC: Record<string, string> = {
  A: 'А',
  B: 'В',
  C: 'С',
  E: 'Е',
  H: 'Н',
  K: 'К',
  M: 'М',
  N: 'Н',
  O: 'О',
  P: 'Р',
  T: 'Т',
  U: 'У',
  V: 'В',
  X: 'Х',
  Y: 'У',
};

export const VEHICLE_REGION_REQUIRED_MESSAGE =
  'Укажите код региона в номере автомобиля (например, А123ВС56)';

export const VEHICLE_PLATE_INVALID_MESSAGE =
  'Некорректный номер автомобиля. Формат: А123ВС56';

function compactPlate(number: string): string {
  const upper = number
    .trim()
    .toUpperCase()
    .replace(/[\s\-_]+/g, '')
    .split('')
    .map((char) => LATIN_TO_CYRILLIC[char] ?? char)
    .join('');
  return upper;
}

function hasRegionSuffix(compact: string): boolean {
  if (!/\d{2,3}$/.test(compact)) return false;
  const prefix = compact.replace(/\d{2,3}$/, '');
  return prefix.length > 0 && /[A-ZА-ЯЁ]$/u.test(prefix.slice(-1));
}

function formatPlateBody(body: string): string {
  const standard = body.match(new RegExp(`^([${PLATE_LETTERS}]\\d{3})([${PLATE_LETTERS}]{2})$`, 'u'));
  if (standard) {
    return `${standard[1]}${standard[2]}`;
  }

  const digitsLetters = body.match(new RegExp(`^(\\d+)([${PLATE_LETTERS}]+)$`, 'u'));
  if (digitsLetters) {
    return `${digitsLetters[1]}${digitsLetters[2]}`;
  }

  return body;
}

/** Номер содержит код региона (оператор вводит его вместе с номером). */
export function hasVehicleRegion(number: string): boolean {
  const compact = compactPlate(number);
  return compact.length > 0 && hasRegionSuffix(compact);
}

/** Проверка номера для сохранения взвешивания: формат и код региона. */
export function validateVehiclePlate(number: string): string | null {
  const compact = compactPlate(number);
  if (!compact) return 'Укажите номер автомобиля';

  const body = `[${PLATE_LETTERS}]\\d{3}[${PLATE_LETTERS}]{2}`;
  const fullMatch = compact.match(new RegExp(`^${body}(\\d{2,3})$`, 'u'));
  if (fullMatch) {
    const region = fullMatch[1];
    if (region === '00' || region === '000') return VEHICLE_PLATE_INVALID_MESSAGE;
    return null;
  }

  if (new RegExp(`^${body}$`, 'u').test(compact)) {
    return VEHICLE_REGION_REQUIRED_MESSAGE;
  }

  return VEHICLE_PLATE_INVALID_MESSAGE;
}

export function normalizeVehicleKey(number: string): string {
  const compact = compactPlate(number);
  if (!compact) return '';
  return compact.toLowerCase();
}

export function formatVehiclePlate(number: string): string {
  const compact = compactPlate(number);
  if (!compact) return '';

  if (!hasRegionSuffix(compact)) {
    return formatPlateBody(compact);
  }

  const regionMatch = compact.match(/(\d{2,3})$/);
  if (!regionMatch || regionMatch.index === undefined) {
    return formatPlateBody(compact);
  }

  const body = compact.slice(0, regionMatch.index);
  const region = regionMatch[1];
  return `${formatPlateBody(body)}${region}`;
}
