const path = require('path');
const fs = require('fs');
const { rcedit } = require('rcedit');

async function embedIconToExe(exePath, iconPath, version) {
    if (!fs.existsSync(exePath) || !fs.existsSync(iconPath)) return;
    await rcedit(exePath, {
        icon: iconPath,
        'file-version': version,
        'product-version': version,
        'version-string': {
            ProductName: 'StreamCast',
            FileDescription: 'StreamCast Desktop App',
            CompanyName: 'StreamCast',
            InternalName: 'StreamCast',
            OriginalFilename: path.basename(exePath)
        }
    });
    console.log('[embed-icon] Embedded icon into:', exePath);
}

// electron-builder afterPack hook: embeds icon into dist/win-unpacked/StreamCast.exe BEFORE NSIS/Portable packaging
exports.default = async function afterPack(context) {
    if (context.electronPlatformName !== 'win32') return;
    const pkg = require(path.join(context.packager.projectDir, 'package.json'));
    const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
    const iconPath = path.join(context.packager.projectDir, 'assets', 'icon.ico');
    await embedIconToExe(exePath, iconPath, pkg.version || '2.0.2');
};

// CLI mode: node embed-icon.js <exePath>
if (require.main === module) {
    const target = process.argv[2];
    const pkg = require(path.join(__dirname, 'package.json'));
    const iconPath = path.join(__dirname, 'assets', 'icon.ico');
    embedIconToExe(target, iconPath, pkg.version || '2.0.2')
        .then(() => process.exit(0))
        .catch((err) => { console.error(err); process.exit(1); });
}
