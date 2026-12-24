// All VITE_* values are public and embedded in the bundle. Never put secrets here.
export const site = {
  contact: import.meta.env.VITE_CONTACT_EMAIL || 'f0m7e3@gmail.com',
  responsible: 'Matías Figueroa',
  reviewed: true,
};
