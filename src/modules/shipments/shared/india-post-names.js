'use strict';

/**
 * India Post still uses old or different names for some places. These maps turn
 * them into the names used in this app. Keys are in normalizeLocation() form.
 */

const STATE_NAMES = {
  'andaman and nicobar': 'Andaman and Nicobar Islands',
  chattisgarh: 'Chhattisgarh',
  'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
  'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu',
  'jammu and kashmir': 'Jammu and Kashmir',
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  uttaranchal: 'Uttarakhand',
};

// India Post lists these under Jammu & Kashmir.
const LADAKH_DISTRICTS = new Set(['leh', 'kargil']);

// Bijapur (now Vijayapura) is left out: Chhattisgarh has a Bijapur too.
const CITY_NAMES = {
  allahabad: 'Prayagraj',
  ananthapur: 'Anantapur',
  bangalore: 'Bengaluru',
  'bangalore rural': 'Bengaluru Rural',
  belgaum: 'Belagavi',
  bellary: 'Ballari',
  'bengaluru urban': 'Bengaluru',
  chickmagalur: 'Chikkamagaluru',
  chikmagalur: 'Chikkamagaluru',
  cuddapah: 'YSR Kadapa',
  davangere: 'Davanagere',
  faizabad: 'Ayodhya',
  gulbarga: 'Kalaburagi',
  gurgaon: 'Gurugram',
  hoshangabad: 'Narmadapuram',
  'kamrup metropolitan': 'Kamrup',
  khorda: 'Khordha',
  mahesana: 'Mehsana',
  mewat: 'Nuh',
  'mumbai city': 'Mumbai',
  'mumbai suburban': 'Mumbai',
  mysore: 'Mysuru',
  'north dinajpur': 'Uttar Dinajpur',
  'paschim bardhaman': 'Bardhaman',
  pondicherry: 'Puducherry',
  'purba bardhaman': 'Bardhaman',
  'raigarh mh': 'Raigad',
  'sas nagar': 'Mohali',
  'sbs nagar': 'Nawanshahr',
  shimoga: 'Shivamogga',
  'south dinajpur': 'Dakshin Dinajpur',
  'sri potti sriramulu nellore': 'Nellore',
  tumkur: 'Tumakuru',
};

const normalizeLocation = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const toCityName = (name) => CITY_NAMES[normalizeLocation(name)] || String(name || '').trim();

const toStateName = (state, district) =>
  LADAKH_DISTRICTS.has(normalizeLocation(district))
    ? 'Ladakh'
    : STATE_NAMES[normalizeLocation(state)] || String(state || '').trim();

module.exports = { normalizeLocation, toCityName, toStateName };
