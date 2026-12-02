'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readXML } = require('@capacitor/cli/dist/util/xml');

const root = path.resolve(__dirname, '..');
const identity = 'com.voxelveda.app';
const origin = 'https://app.voxelveda.com';
const capacitorVersion = '8.5.2';
// The official capacitor-swift-pm 8.5.2 tag was independently resolved through
// GitHub's git/ref endpoint, rather than copied from the candidate lock file.
const capacitorRevision = '0b6882e9a3288342aacf36348e5a94e4f1dd7b13';
const logoHash = 'ea69c23f603a79ae6e077798e7ceea6186f139ad2433e364591b1f4054b68312';
const iconPath = 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png';
const iconHash = 'd09393b33ffc4c2489f1707754513cc3b031644739c0d94a85fe7ba28130df64';
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function verifySourceIcon(project) {
  const catalog = json('ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json');
  assert.deepEqual(catalog.images, [{ filename: 'AppIcon-512@2x.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
    'The app icon catalog selects the single verified full-square original-logo derivative');
  const names = [...project.matchAll(/ASSETCATALOG_COMPILER_APPICON_NAME\s*=\s*([^;\s]+)\s*;/g)].map(match => match[1].replaceAll('"', ''));
  assert(names.length >= 2 && names.every(name => name === 'AppIcon'), 'Every App configuration compiles the verified AppIcon catalog');
  const icon = fs.readFileSync(path.join(root, iconPath));
  assert.deepEqual(icon.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(icon.toString('ascii', 12, 16), 'IHDR');
  assert.equal(icon.readUInt32BE(16), 1024); assert.equal(icon.readUInt32BE(20), 1024);
  assert.equal(icon[24], 8); assert.equal(icon[25], 2, 'App Store source is opaque RGB, with no alpha channel');
  assert.equal(hash(icon), iconHash, 'The native icon must be the pinned branded derivative, never the Capacitor template');
}

function verifyCompiledIcon(bundle, info) {
  const primary = [info.CFBundleIcons, info['CFBundleIcons~ipad']].map(icons => icons?.CFBundlePrimaryIcon).filter(Boolean);
  assert(primary.length, 'Apple emitted primary application icon metadata in the actual bundle');
  assert(primary.some(icon => icon.CFBundleIconName === 'AppIcon') &&
    primary.every(icon => icon.CFBundleIconName === undefined || icon.CFBundleIconName === 'AppIcon'),
  'Apple identifies AppIcon as primary; older family metadata may inherit the shared name');
  assert(primary.every(icon => icon.CFBundleIconFiles === undefined || Array.isArray(icon.CFBundleIconFiles)), 'Primary icon files use Apple array metadata');
  const filenames = [...new Set(primary.flatMap(icon => icon.CFBundleIconFiles || []))];
  assert(filenames.length && filenames.every(name => typeof name === 'string' && name.startsWith('AppIcon') && /^[A-Za-z0-9_.@~-]+$/.test(name) && !name.includes('..')),
    'The primary metadata names compiled application icon renditions');
  const compiled = fs.readdirSync(bundle).filter(file => file.endsWith('.png') && filenames.some(name => {
    const base = name.replace(/\.png$/i, '');
    return file.startsWith(base) && /^(?:@[123]x)?(?:~[A-Za-z0-9_-]+)?\.png$/.test(file.slice(base.length));
  }));
  assert(compiled.length, 'At least one actual compiled primary icon PNG is present; prepared catalog files are insufficient');
  const car = path.join(bundle, 'Assets.car');
  assert(fs.lstatSync(car).isFile() && fs.statSync(car).size > 0, 'The actual compiled asset catalog exists');
  const catalog = JSON.parse(execFileSync('xcrun', ['assetutil', '--info', car], { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 }));
  const primaryBases = filenames.map(name => name.replace(/\.png$/i, ''));
  const matchesPrimary = value => typeof value === 'string' && (value === 'AppIcon' ||
    primaryBases.includes(value.replace(/\.png$/i, '')) || compiled.includes(value) || compiled.includes(value + '.png') ||
    path.basename(value) === path.basename(iconPath));
  assert(Array.isArray(catalog) && catalog.some(entry => (matchesPrimary(entry.Name) || matchesPrimary(entry.RenditionName)) &&
    /image|icon/i.test(String(entry.AssetType || 'Image')) && Number(entry.PixelWidth) > 0 && Number(entry.PixelHeight) > 0),
  'Apple parses compiled AppIcon image renditions from Assets.car, including simulator/export filtering');

  // Use the platform image decoder for Apple's optimized PNG representations.
  // Compare pixels rather than file bytes: actool may recompress, scale, color
  // convert or thin its outputs differently for simulator, archive and export.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voxel-ios-icon-proof-'));
  try {
    const decodedIcons = compiled.map(file => {
      const location = path.join(bundle, file);
      assert(fs.lstatSync(location).isFile(), 'Compiled primary icon must be a regular bundle resource');
      const bytes = fs.readFileSync(location);
      let optimized = false;
      for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = bytes.readUInt32BE(offset), kind = bytes.toString('ascii', offset + 4, offset + 8);
        assert(length <= bytes.length - offset - 12, 'The compiled primary icon has complete PNG chunks');
        if (kind === 'CgBI') { optimized = true; break; }
        if (kind === 'IDAT' || kind === 'IEND') break;
        offset += length + 12;
      }
      if (!optimized) return location;
      // Device/export PNGs may use Apple's CgBI variant, unlike simulator
      // resources. Revert that packaging optimization before pixel decoding.
      const decoded = path.join(directory, file);
      execFileSync('xcrun', ['--sdk', 'iphoneos', 'pngcrush', '-revert-iphone-optimizations', '-q', location, decoded],
        { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 1024 * 1024 });
      assert(fs.statSync(decoded).size > 0, 'The platform decoded its optimized primary PNG');
      return decoded;
    });
    const verifier = path.join(directory, 'IconProof.swift');
    fs.writeFileSync(verifier, `import Foundation
import CoreGraphics
import ImageIO

enum IconProofError: Error { case invalidImage(String), invalidSize, renderingFailed, wrongArtwork(String) }
func image(_ path: String) throws -> CGImage {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let result = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw IconProofError.invalidImage(path) }
    return result
}
func pixels(_ image: CGImage, width: Int, height: Int) throws -> [UInt8] {
    guard width >= 16, height >= 16, width <= 2048, height <= 2048, width == height else { throw IconProofError.invalidSize }
    guard let color = CGColorSpace(name: CGColorSpace.sRGB) else { throw IconProofError.renderingFailed }
    var result = [UInt8](repeating: 0, count: width * height * 4)
    let rendered = result.withUnsafeMutableBytes { raw -> Bool in
        guard let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
            bytesPerRow: width * 4, space: color,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue) else { return false }
        context.interpolationQuality = .high
        context.setBlendMode(.copy)
        context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height)))
        return true
    }
    guard rendered else { throw IconProofError.renderingFailed }
    return result
}
let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2 else { throw IconProofError.invalidSize }
let reference = try image(arguments[0])
var proof = [[String: Any]]()
for filename in arguments.dropFirst() {
    let actualImage = try image(filename)
    let width = actualImage.width, height = actualImage.height
    let actual = try pixels(actualImage, width: width, height: height)
    let expected = try pixels(reference, width: width, height: height)
    var difference: UInt64 = 0
    var opaque = true
    for offset in stride(from: 0, to: actual.count, by: 4) {
        if actual[offset + 3] != 255 { opaque = false }
        for channel in 0..<3 { difference += UInt64(abs(Int(actual[offset + channel]) - Int(expected[offset + channel]))) }
    }
    let error = Double(difference) / Double(width * height * 3 * 255)
    guard opaque, error <= 0.06 else { throw IconProofError.wrongArtwork(URL(fileURLWithPath: filename).lastPathComponent) }
    proof.append(["filename": URL(fileURLWithPath: filename).lastPathComponent,
        "width": width, "height": height, "opaque": opaque, "mean_absolute_error": error])
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: proof, options: [.sortedKeys]))
`);
    const result = JSON.parse(execFileSync('xcrun', ['--sdk', 'macosx', 'swift', '-module-cache-path', path.join(directory, 'modules'), verifier,
      path.join(root, iconPath), ...decodedIcons], { encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 }));
    assert.equal(result.length, compiled.length);
    assert(result.every(entry => entry.opaque === true && Number.isFinite(entry.mean_absolute_error) && entry.mean_absolute_error <= 0.06));
    console.log('Verified compiled primary AppIcon artwork against the unchanged original logo: ' + JSON.stringify(result));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function options(args) {
  let prepared = false, bundle = null;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--prepared' && !prepared) prepared = true;
    else if (args[index] === '--bundle' && !bundle && args[index + 1] && !args[index + 1].startsWith('--')) bundle = path.resolve(args[++index]);
    else throw new Error('Usage: node scripts/ios-native-contract-test.js [--prepared | --bundle <App.app>]');
  }
  assert(!(prepared && bundle), 'Choose either the prepared source resources or the actual built bundle');
  return { prepared, bundle };
}

function verifyConfiguration(config) {
  assert.equal(config.appId, identity, 'The existing application identity must survive resource generation');
  assert.equal(config.appName, 'Voxel Veda');
  assert.equal(config.webDir, 'native-shell');
  assert.equal(config.server?.url, origin, 'Startup remains on the canonical HTTPS application');
  assert.equal(config.server?.cleartext, false);
  assert.deepEqual(config.server?.allowNavigation, ['app.voxelveda.com'], 'The native allowlist must not include wildcard or unrelated hosts');
  assert.equal(config.loggingBehavior, 'none', 'Native configuration must not log private navigation URLs');
}

async function verifyResources(directory) {
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'capacitor.config.json'), 'utf8'));
  verifyConfiguration(config);
  assert.deepEqual(config.server, json('capacitor.config.json').server, 'The prepared/built startup configuration agrees with the checked-in source');
  const cordova = await readXML(path.join(directory, 'config.xml'));
  assert(cordova.widget, 'The app includes a parser-valid generated Cordova config.xml');
  assert.equal(cordova.widget.$?.xmlns, 'http://www.w3.org/ns/widgets');
  assert(cordova.widget.$?.version, 'The generated Cordova resource has its expected widget metadata');

  const entry = fs.readFileSync(path.join(directory, 'public/index.html'));
  assert.deepEqual(entry, fs.readFileSync(path.join(root, 'native-shell/index.html')), 'The actual bundled fallback/connection page must exactly match the canonical shell');
  const logo = fs.readFileSync(path.join(directory, 'public/logo.png'));
  assert.equal(hash(logo), logoHash, 'The actual bundled logo is the unchanged original');
  assert.deepEqual(logo, fs.readFileSync(path.join(root, 'native-shell/logo.png')));
}

async function run() {
  const selected = options(process.argv.slice(2));
  const config = json('capacitor.config.json');
  verifyConfiguration(config);

  const lock = json('package-lock.json');
  const packageJSON = json('package.json');
  for (const name of ['core', 'ios', 'android', 'cli']) {
    const dependency = '@capacitor/' + name;
    assert.equal(lock.packages['node_modules/' + dependency]?.version, capacitorVersion, dependency + ' must share the native runtime version');
    assert.equal(packageJSON.dependencies?.[dependency] || packageJSON.devDependencies?.[dependency], capacitorVersion);
  }
  const manifest = read('ios/App/CapApp-SPM/Package.swift');
  const exactPackages = [...manifest.matchAll(/\.package\(\s*url:\s*"([^"]+)"\s*,\s*exact:\s*"([^"]+)"\s*\)/g)];
  assert.equal(exactPackages.length, 1, 'The native Swift package declares one exact remote dependency');
  assert.equal(exactPackages[0][1], 'https://github.com/ionic-team/capacitor-swift-pm.git');
  assert.equal(exactPackages[0][2], capacitorVersion, 'SwiftPM and the npm iOS runtime must resolve the same release');
  const resolved = json('ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved');
  assert([2, 3].includes(resolved.version), 'Xcode can consume the checked-in SwiftPM resolved format');
  assert.equal(resolved.pins.length, 1, 'The official Capacitor manifest has no additional remote dependencies');
  const pin = resolved.pins[0];
  assert.equal(pin.identity, 'capacitor-swift-pm');
  assert.equal(pin.kind, 'remoteSourceControl');
  assert.equal(pin.location, 'https://github.com/ionic-team/capacitor-swift-pm.git');
  assert.equal(pin.state.version, capacitorVersion);
  assert.equal(pin.state.revision, capacitorRevision, 'The lock resolves the verified official release tag, not a fabricated revision');
  assert.equal(pin.state.branch, undefined, 'An unpinned moving branch cannot replace the exact dependency');

  const project = read('ios/App/App.xcodeproj/project.pbxproj');
  verifySourceIcon(project);
  const sources = project.slice(project.indexOf('/* Begin PBXSourcesBuildPhase section */'), project.indexOf('/* End PBXSourcesBuildPhase section */'));
  assert.match(sources, /VoxelInventoryNotificationHandler\.swift in Sources/, 'The inventory presentation handler must be compiled into the App target');
  assert.equal(config.plugins?.PushNotifications?.presentationOptions, undefined,
    'Inventory foreground presentation must not alter the default for other push channels');
  const bundleIdentifiers = [...project.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^;"\s]+)"?\s*;/g)].map(match => match[1]);
  assert(bundleIdentifiers.length >= 2, 'Both existing Xcode build configurations retain an explicit bundle identity');
  assert.deepEqual([...new Set(bundleIdentifiers)], [identity], 'No build configuration changes the installed application identity');
  const storyboard = await readXML(path.join(root, 'ios/App/App/Base.lproj/Main.storyboard'));
  const initial = storyboard.document.$.initialViewController;
  const controllers = storyboard.document.scenes.flatMap(scenes => scenes.scene || []).flatMap(scene => scene.objects || []).flatMap(objects => objects.viewController || []);
  const controller = controllers.find(item => item.$?.id === initial);
  assert(controller, 'The actual initial storyboard scene exists');
  assert.equal(controller.$.customClass, 'VoxelVedaViewController', 'The actual launch scene uses the application navigation controller');
  assert.equal(controller.$.customModule, 'App');
  assert.equal(controller.$.customModuleProvider, 'target');
  assert.equal(hash(fs.readFileSync(path.join(root, 'native-shell/logo.png'))), logoHash);
  assert.equal(hash(fs.readFileSync(path.join(root, 'public/logo.png'))), logoHash);

  if (selected.prepared) await verifyResources(path.join(root, 'ios/App/App'));
  if (selected.bundle) {
    assert(fs.statSync(selected.bundle).isDirectory(), 'The requested built application bundle exists');
    await verifyResources(selected.bundle);
    // A real Xcode build commonly emits a binary plist. Ask the platform parser
    // for its decoded metadata instead of treating it as source XML/text.
    const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(selected.bundle, 'Info.plist')], { encoding: 'utf8' }));
    assert.equal(info.CFBundleIdentifier, identity, 'The built application, not only its source settings, has the existing bundle identity');
    for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
      assert.equal(typeof info[key], 'string', 'The built app records ' + key);
      assert(info[key].trim() && !info[key].includes('$('), 'The built ' + key + ' was resolved by Xcode');
    }
    assert.equal(info.CFBundlePackageType, 'APPL');
    verifyCompiledIcon(selected.bundle, info);
    console.log('Verified built bundle metadata: ' + identity + ' version ' + info.CFBundleShortVersionString + ' (' + info.CFBundleVersion + '). This check alone does not establish signing, installed-device, TestFlight or App Store distribution.');
  }
  console.log('iOS native contract passed: existing identity, canonical startup, official pinned Capacitor ' + capacitorVersion + ', actual launch storyboard, unchanged logo and branded opaque AppIcon' + (selected.prepared || selected.bundle ? ', parser-valid generated resources and exact bundled shell bytes.' : '. Run --prepared after cap sync and --bundle after the actual Xcode build to verify generated artifacts.'));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
