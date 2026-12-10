import type { PlaceView } from './places.js';

/**
 * DEVELOPMENT STAND-IN DATA: Accra, Tema and Kumasi places from the designs, used for place
 * search until the Google Maps key exists (D-015, D-049). Refused in production.
 */
export const SEED_PLACES: PlaceView[] = [
  {
    id: 'p-abossey',
    title: 'Abossey Okai',
    subtitle: 'Ring Road West',
    area: 'Abossey Okai',
    coord: { latitude: 5.5568, longitude: -0.2253 },
  },
  {
    id: 'p-community1',
    title: 'Community 1 Market',
    subtitle: 'Market Road, Tema',
    area: 'Tema',
    coord: { latitude: 5.6698, longitude: -0.0166 },
  },
  {
    id: 'p-kaneshie',
    title: 'Kaneshie Market',
    subtitle: 'Kaneshie, Accra',
    area: 'Kaneshie',
    coord: { latitude: 5.5649, longitude: -0.2365 },
  },
  {
    id: 'p-makola',
    title: 'Makola Market',
    subtitle: 'Central Accra',
    area: 'Makola',
    coord: { latitude: 5.5502, longitude: -0.2087 },
  },
  {
    id: 'p-circle',
    title: 'Kwame Nkrumah Circle',
    subtitle: 'Accra',
    area: 'Circle',
    coord: { latitude: 5.5699, longitude: -0.2167 },
  },
  {
    id: 'p-spintex',
    title: 'Spintex Road',
    subtitle: 'Accra',
    area: 'Spintex',
    coord: { latitude: 5.6359, longitude: -0.1094 },
  },
  {
    id: 'p-madina',
    title: 'Madina Market',
    subtitle: 'Madina, Accra',
    area: 'Madina',
    coord: { latitude: 5.6833, longitude: -0.1667 },
  },
  {
    id: 'p-dansoman',
    title: 'Last Stop',
    subtitle: 'Dansoman',
    area: 'Dansoman',
    coord: { latitude: 5.539, longitude: -0.267 },
  },
  {
    id: 'p-kasoa',
    title: 'Kasoa Old Market',
    subtitle: 'Kasoa',
    area: 'Kasoa',
    coord: { latitude: 5.5342, longitude: -0.4194 },
  },
  {
    id: 'p-tema-harbour',
    title: 'Tema Harbour, Gate 2',
    subtitle: 'Tema',
    area: 'Tema',
    coord: { latitude: 5.6362, longitude: 0.0108 },
  },
  {
    id: 'p-osu',
    title: 'Oxford Street',
    subtitle: 'Osu, Accra',
    area: 'Osu',
    coord: { latitude: 5.556, longitude: -0.1826 },
  },
  {
    id: 'p-weija',
    title: 'Weija Junction',
    subtitle: 'Weija',
    area: 'Weija',
    coord: { latitude: 5.5551, longitude: -0.3367 },
  },
  {
    id: 'p-kumasi',
    title: 'Kumasi Central Market',
    subtitle: 'Kumasi',
    area: 'Kumasi',
    coord: { latitude: 6.6936, longitude: -1.6244 },
  },
];
