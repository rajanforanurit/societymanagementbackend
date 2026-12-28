// Mirrors DeliveryBrand in the Guard form. Custom couriers keep their actual name.
export const companies = {
  Blinkit: 'GROCERY',
  Zepto: 'GROCERY',
  Swiggy: 'FOOD',
  Zomato: 'FOOD',
  Amazon: 'PARCEL',
  Flipkart: 'PARCEL',
  Myntra: 'PARCEL',
  Meesho: 'PARCEL',
  'Blue Dart': 'PARCEL',
  DTDC: 'PARCEL',
  'India Post': 'COURIER',
} as const;
type Company = keyof typeof companies;
const key = (s: string) =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\d]/gu, '');
const names = new Map<string, Company>();
const aliases: Record<Company, string[]> = {
  Blinkit: ['ब्लिंकिट', 'ब्लिंकइट'],
  Zepto: ['ज़ेप्टो', 'जेप्टो'],
  Swiggy: ['स्विगी', 'swigy'],
  Zomato: ['जोमैटो', 'ज़ोमैटो', 'जोमाटो', 'ज़ोमाटो'],
  Amazon: ['अमेज़न', 'अमेजन', 'अमेजॉन', 'अमेज़ॉन'],
  Flipkart: ['फ्लिपकार्ट'],
  Myntra: ['मिंत्रा', 'मिन्त्रा', 'मिंट्रा'],
  Meesho: ['मीशो'],
  'Blue Dart': ['ब्लू डार्ट'],
  DTDC: ['डी टी डी सी'],
  'India Post': ['इंडिया पोस्ट', 'भारतीय डाक'],
};
for (const name of Object.keys(companies) as Company[]) {
  for (const spelling of [name, ...aliases[name]]) names.set(key(spelling), name);
}
export function companyChoice(raw?: string) {
  const value = raw?.trim() ?? '';
  const normalized = key(value);
  const brand = names.get(normalized);
  if (brand) return { brand, company: brand, type: companies[brand] };
  const placeholder = [
    'other',
    'others',
    'othercompany',
    'othercourier',
    'अन्य',
    'अदर',
    'दूसरीकंपनी',
    'कोईऔर',
    'delivery',
    'courier',
    'parcel',
    'unknown',
    'डिलीवरी',
    'पार्सल',
    'कूरियर',
  ].includes(normalized);
  return {
    brand: 'Other',
    company: !placeholder && normalized.length >= 2 && value.length <= 80 && /\p{L}/u.test(value) ? value : undefined,
    type: 'OTHER',
  };
}
