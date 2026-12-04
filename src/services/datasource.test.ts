import { mergeLokiSamples } from './datasource';

describe('datasource', () => {
  describe('mergeLokiSamples', () => {
    it('should merge dataframes', () => {
      expect(
        mergeLokiSamples(
          [
            [100, 10],
            [110, 20],
          ],
          [
            [90, 3],
            [100, 7],
            [110, 11],
            [120, 13],
          ]
        )
      ).toEqual([
        [90, 3],
        [100, 17],
        [110, 31],
        [120, 13],
      ]);
    });
  });
});
