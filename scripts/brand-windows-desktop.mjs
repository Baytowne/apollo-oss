import { rcedit } from 'rcedit';

const [exe, icon, version] = process.argv.slice(2);
if (!exe || !icon || !/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Usage: node scripts/brand-windows-desktop.mjs <exe> <Apollo.ico> <x.y.z>');
await rcedit(exe, {
  icon,
  'file-version': `${version}.0`,
  'product-version': `${version}.0`,
  'requested-execution-level': 'asInvoker',
  'version-string': {
    CompanyName: 'Apollo',
    FileDescription: 'Apollo',
    ProductName: 'Apollo',
    InternalName: 'Apollo',
    OriginalFilename: 'Apollo.exe',
    LegalCopyright: '',
  },
});
console.log('APOLLO_EXE_BRANDED');
