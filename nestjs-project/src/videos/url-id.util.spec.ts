import { generateVideoUrlId, VIDEO_URL_ID_LENGTH } from './url-id.util';

describe('url-id.util', () => {
  it('generates an id with the configured length', () => {
    expect(generateVideoUrlId()).toHaveLength(VIDEO_URL_ID_LENGTH);
  });

  it('uses only alphanumeric characters', () => {
    for (let i = 0; i < 100; i++) {
      expect(generateVideoUrlId()).toMatch(/^[A-Za-z0-9]{11}$/);
    }
  });

  it('generates unique ids across a large sample', () => {
    const ids = new Set(
      Array.from({ length: 10000 }, () => generateVideoUrlId()),
    );
    expect(ids.size).toBe(10000);
  });
});
