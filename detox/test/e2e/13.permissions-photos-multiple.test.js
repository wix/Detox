const { RESULTS } = require('react-native-permissions');

const LOCATION_ALWAYS = 'location_always';

const PHOTO_LIBRARY = 'photo_library';
const PHOTO_LIBRARY_ADD_ONLY = 'photo_library_add_only';

describe(':ios: Permissions', () => {
  describe("photos", () => {
    const photoLibrary = element(by.id(PHOTO_LIBRARY));
    const photoLibraryAddOnly = element(by.id(PHOTO_LIBRARY_ADD_ONLY));

    it('should find status elements', async () => {
      await device.launchApp({delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toBeVisible();
      await expect(photoLibraryAddOnly).toBeVisible();
    });

    it('should show default permissions when undefined', async () => {
      await device.launchApp({delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toHaveText(RESULTS.DENIED);
      await expect(photoLibraryAddOnly).toHaveText(RESULTS.DENIED);
    });

    it('should show default permissions when defined to `unset`', async () => {
      const permissions = {photos: 'unset'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toHaveText(RESULTS.DENIED);
      await expect(photoLibraryAddOnly).toHaveText(RESULTS.DENIED);
    });

    it('should grant permission `limited`', async () => {
      const permissions = {photos: 'limited'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toHaveText(RESULTS.DENIED);
      await expect(photoLibraryAddOnly).toHaveText(RESULTS.GRANTED);
    });

    it('should grant permission', async () => {
      const permissions = {photos: 'YES'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toHaveText(RESULTS.GRANTED);
      await expect(photoLibraryAddOnly).toHaveText(RESULTS.GRANTED);
    });

    it('should block permissions', async () => {
      const permissions = {photos: 'NO'};

      await device.launchApp({permissions, delete: true});
      await element(by.text('Permissions')).tap();

      await expect(photoLibrary).toHaveText(RESULTS.BLOCKED);
      await expect(photoLibraryAddOnly).toHaveText(RESULTS.DENIED);
    });
  });

  it('should grant or block multiple permissions', async () => {
    const permissions = {
      photos: 'YES',
      camera: 'YES',
      location: 'never'
    };

    await device.launchApp({permissions, delete: true});
    await element(by.text('Permissions')).tap();

    await expect(element(by.id('photo_library'))).toHaveText(RESULTS.GRANTED);
    await expect(element(by.id('camera'))).toHaveText(RESULTS.GRANTED);
    await expect(element(by.id(LOCATION_ALWAYS))).toHaveText(RESULTS.BLOCKED);
  });
});
