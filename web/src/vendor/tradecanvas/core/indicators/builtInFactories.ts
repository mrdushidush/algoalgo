import type { IndicatorPlugin } from '@tradecanvas/commons';
import { SMAIndicator } from './overlay/SMA';
import { EMAIndicator } from './overlay/EMA';
import { BollingerBandsIndicator } from './overlay/BollingerBands';
import { VWAPIndicator } from './overlay/VWAP';
import { IchimokuIndicator } from './overlay/Ichimoku';
import { ParabolicSARIndicator } from './overlay/ParabolicSAR';
import { SupertrendIndicator } from './overlay/Supertrend';
import { KeltnerChannelIndicator } from './overlay/KeltnerChannel';
import { DonchianChannelIndicator } from './overlay/DonchianChannel';
import { PivotPointsIndicator } from './overlay/PivotPoints';
import { AnchoredVWAPIndicator } from './overlay/AnchoredVWAP';
import { ZigZagIndicator } from './overlay/ZigZag';
import { LinearRegressionChannelIndicator } from './overlay/LinearRegressionChannel';
import { HullMAIndicator } from './overlay/HullMA';
import { MTFMovingAverageIndicator } from './overlay/MTFMovingAverage';
import { SessionVWAPIndicator } from './overlay/SessionVWAP';
import { ChandelierExitIndicator } from './overlay/ChandelierExit';
import { AlligatorIndicator } from './overlay/Alligator';
import { VWMAIndicator } from './overlay/VWMA';
import { WMAIndicator } from './overlay/WMA';
import { EnvelopeIndicator } from './overlay/Envelope';
import { TEMAIndicator } from './overlay/TEMA';
import { AwesomeOscillatorIndicator } from './panel/AwesomeOscillator';
import { ChaikinOscillatorIndicator } from './panel/ChaikinOscillator';
import { RSIIndicator } from './panel/RSI';
import { MACDIndicator } from './panel/MACD';
import { StochasticIndicator } from './panel/Stochastic';
import { ATRIndicator } from './panel/ATR';
import { ADXIndicator } from './panel/ADX';
import { OBVIndicator } from './panel/OBV';
import { WilliamsRIndicator } from './panel/WilliamsR';
import { CCIIndicator } from './panel/CCI';
import { MFIIndicator } from './panel/MFI';
import { AroonIndicator } from './panel/Aroon';
import { ROCIndicator } from './panel/ROC';
import { TSIIndicator } from './panel/TSI';
import { CMFIndicator } from './panel/CMF';
import { VolumeDeltaIndicator } from './panel/VolumeDelta';
import { VortexIndicator } from './panel/Vortex';
import { ChoppinessIndexIndicator } from './panel/ChoppinessIndex';
import { UltimateOscillatorIndicator } from './panel/UltimateOscillator';
import { ForceIndexIndicator } from './panel/ForceIndex';
import { ConnorsRSIIndicator } from './panel/ConnorsRSI';
import { CoppockIndicator } from './panel/Coppock';
import { KSTIndicator } from './panel/KST';
import { ElderRayIndicator } from './panel/ElderRay';
import { SchaffTrendCycleIndicator } from './panel/SchaffTrendCycle';
import { KlingerIndicator } from './panel/Klinger';
import { FisherTransformIndicator } from './panel/FisherTransform';
import { DetrendedPriceOscillatorIndicator } from './panel/DetrendedPriceOscillator';
import { BalanceOfPowerIndicator } from './panel/BalanceOfPower';
import { MassIndexIndicator } from './panel/MassIndex';
import { ChandeMomentumIndicator } from './panel/ChandeMomentum';
import { TRIXIndicator } from './panel/TRIX';
import { EaseOfMovementIndicator } from './panel/EaseOfMovement';
import { PriceVolumeTrendIndicator } from './panel/PriceVolumeTrend';
import { WilliamsADIndicator } from './panel/WilliamsAD';
import { ChaikinVolatilityIndicator } from './panel/ChaikinVolatility';
import { RelativeVigorIndicator } from './panel/RelativeVigor';
import { StochasticRSIIndicator } from './panel/StochasticRSI';
import { PercentagePriceOscillatorIndicator } from './panel/PercentagePriceOscillator';
import { AcceleratorOscillatorIndicator } from './panel/AcceleratorOscillator';
import { RelativeMomentumIndexIndicator } from './panel/RelativeMomentumIndex';
import { DisparityIndexIndicator } from './panel/DisparityIndex';
import { QstickIndicator } from './panel/Qstick';
import { PrettyGoodOscillatorIndicator } from './panel/PrettyGoodOscillator';
import { StdDevIndicator } from './panel/StdDev';
import { VolumeProfileIndicator } from './panel/VolumeProfile';
import { AccumulationDistributionIndicator } from './panel/AccumulationDistribution';
import { VROCIndicator } from './panel/VROC';
import { DEMAIndicator } from './overlay/DEMA';
import { SMMAIndicator } from './overlay/SMMA';
import { ALMAIndicator } from './overlay/ALMA';
import { KAMAIndicator } from './overlay/KAMA';
import { LSMAIndicator } from './overlay/LSMA';
import { McGinleyDynamicIndicator } from './overlay/McGinleyDynamic';
import { MACrossIndicator } from './overlay/MACross';
import { WilliamsFractalsIndicator } from './overlay/WilliamsFractals';
import { ChandeKrollStopIndicator } from './overlay/ChandeKrollStop';
import { BollingerPercentBIndicator } from './panel/BollingerPercentB';
import { BollingerBandWidthIndicator } from './panel/BollingerBandWidth';
import { MomentumIndicator } from './panel/Momentum';
import { HistoricalVolatilityIndicator } from './panel/HistoricalVolatility';
import { VolumeOscillatorIndicator } from './panel/VolumeOscillator';
import { UlcerIndexIndicator } from './panel/UlcerIndex';
import { StochasticMomentumIndexIndicator } from './panel/StochasticMomentumIndex';
import { RelativeVolatilityIndexIndicator } from './panel/RelativeVolatilityIndex';
import { TrendStrengthIndexIndicator } from './panel/TrendStrengthIndex';
import { LinearRegressionSlopeIndicator } from './panel/LinearRegressionSlope';
import { StandardErrorIndicator } from './panel/StandardError';
import { AverageDayRangeIndicator } from './panel/AverageDayRange';
import { NetVolumeIndicator } from './panel/NetVolume';
import { StandardErrorBandsIndicator } from './overlay/StandardErrorBands';
import { GuppyMMAIndicator } from './overlay/GuppyMMA';
import { MARibbonIndicator } from './overlay/MARibbon';
import { AveragePriceIndicator, MedianPriceIndicator, TypicalPriceIndicator, WeightedCloseIndicator } from './overlay/PriceAverages';
import { PsychologicalLineIndicator, NewPsychologicalLineIndicator } from './panel/PsychologicalLine';
import { VolumeRatioIndicator } from './panel/VolumeRatio';
import { ABRatioIndicator } from './panel/ABRatio';
import { SonarIndicator } from './panel/Sonar';
import { SigmaIndicator } from './panel/Sigma';
import { VerticalHorizontalFilterIndicator } from './panel/VerticalHorizontalFilter';
import { RSquaredIndicator } from './panel/RSquared';
import { RandomWalkIndexIndicator } from './panel/RandomWalkIndex';
import { NegativeVolumeIndexIndicator, PositiveVolumeIndexIndicator } from './panel/VolumeIndexes';
import { TrueRangeIndicator } from './panel/TrueRange';
import { IntradayIntensityIndicator } from './panel/IntradayIntensity';
import { VolumeVsAverageIndicator, VolumeChangeIndicator, TradeValueIndicator } from './panel/VolumeComparisons';
import { BinaryWaveIndicator } from './panel/BinaryWave';
import { SmoothedROCIndicator } from './panel/SmoothedROC';
import { TimeSeriesForecastIndicator } from './overlay/TimeSeriesForecast';
import { DeMarkRangeIndicator } from './overlay/DeMarkRange';
import { MARainbowIndicator } from './overlay/MARainbow';
import { CandlePatternsIndicator } from './overlay/CandlePatterns';
import { FairValueGapsIndicator } from './overlay/FairValueGaps';
import { RSIDivergenceIndicator } from './panel/RSIDivergence';
import { SessionVolumeProfileIndicator } from './overlay/SessionVolumeProfile';
import { OrderBlocksIndicator } from './overlay/OrderBlocks';
import { MAChannelIndicator } from './overlay/MAChannel';
import { HammingMAIndicator } from './overlay/HammingMA';
import { MADoubleIndicator, MATripleIndicator } from './overlay/MovingAverageSets';
import { VolatilityIndexIndicator } from './overlay/VolatilityIndex';
import { AccumulativeSwingIndexIndicator } from './panel/AccumulativeSwingIndex';
import { AdvanceDeclineIndicator } from './panel/AdvanceDecline';
import { MajorityRuleIndicator } from './panel/MajorityRule';
import { ChopZoneIndicator } from './panel/ChopZone';
import { SMIErgodicIndicator } from './panel/SMIErgodic';
import { PriceOscillatorIndicator } from './panel/PriceOscillator';
import { VolatilityOHLCIndicator, VolatilityZeroTrendIndicator } from './panel/VolatilityEstimators';

/**
 * A new instance of each built-in indicator, in the order the chart lists
 * them. The chart's registry and the indicator worker both make theirs from
 * this one list, so the worker can compute every built-in the chart has.
 */
export const BUILT_IN_FACTORIES: readonly (() => IndicatorPlugin)[] = [
  () => new SMAIndicator(),
  () => new EMAIndicator(),
  () => new BollingerBandsIndicator(),
  () => new VWAPIndicator(),
  () => new IchimokuIndicator(),
  () => new ParabolicSARIndicator(),
  () => new SupertrendIndicator(),
  () => new KeltnerChannelIndicator(),
  () => new DonchianChannelIndicator(),
  () => new PivotPointsIndicator(),
  () => new AnchoredVWAPIndicator(),
  () => new ZigZagIndicator(),
  () => new LinearRegressionChannelIndicator(),
  () => new HullMAIndicator(),
  () => new MTFMovingAverageIndicator(),
  () => new SessionVWAPIndicator(),
  () => new ChandelierExitIndicator(),
  () => new AlligatorIndicator(),
  () => new VWMAIndicator(),
  () => new WMAIndicator(),
  () => new EnvelopeIndicator(),
  () => new TEMAIndicator(),
  () => new RSIIndicator(),
  () => new MACDIndicator(),
  () => new StochasticIndicator(),
  () => new ATRIndicator(),
  () => new ADXIndicator(),
  () => new OBVIndicator(),
  () => new WilliamsRIndicator(),
  () => new CCIIndicator(),
  () => new MFIIndicator(),
  () => new AroonIndicator(),
  () => new ROCIndicator(),
  () => new TSIIndicator(),
  () => new CMFIndicator(),
  () => new StdDevIndicator(),
  () => new VolumeProfileIndicator(),
  () => new AccumulationDistributionIndicator(),
  () => new VROCIndicator(),
  () => new AwesomeOscillatorIndicator(),
  () => new ChaikinOscillatorIndicator(),
  () => new VolumeDeltaIndicator(),
  () => new VortexIndicator(),
  () => new ChoppinessIndexIndicator(),
  () => new UltimateOscillatorIndicator(),
  () => new ForceIndexIndicator(),
  () => new ConnorsRSIIndicator(),
  () => new CoppockIndicator(),
  () => new KSTIndicator(),
  () => new ElderRayIndicator(),
  () => new SchaffTrendCycleIndicator(),
  () => new KlingerIndicator(),
  () => new FisherTransformIndicator(),
  () => new DetrendedPriceOscillatorIndicator(),
  () => new BalanceOfPowerIndicator(),
  () => new MassIndexIndicator(),
  () => new ChandeMomentumIndicator(),
  () => new TRIXIndicator(),
  () => new EaseOfMovementIndicator(),
  () => new PriceVolumeTrendIndicator(),
  () => new WilliamsADIndicator(),
  () => new ChaikinVolatilityIndicator(),
  () => new RelativeVigorIndicator(),
  () => new StochasticRSIIndicator(),
  () => new PercentagePriceOscillatorIndicator(),
  () => new AcceleratorOscillatorIndicator(),
  () => new RelativeMomentumIndexIndicator(),
  () => new DisparityIndexIndicator(),
  () => new QstickIndicator(),
  () => new PrettyGoodOscillatorIndicator(),
  () => new DEMAIndicator(),
  () => new SMMAIndicator(),
  () => new ALMAIndicator(),
  () => new KAMAIndicator(),
  () => new LSMAIndicator(),
  () => new McGinleyDynamicIndicator(),
  () => new MACrossIndicator(),
  () => new WilliamsFractalsIndicator(),
  () => new ChandeKrollStopIndicator(),
  () => new BollingerPercentBIndicator(),
  () => new BollingerBandWidthIndicator(),
  () => new MomentumIndicator(),
  () => new HistoricalVolatilityIndicator(),
  () => new VolumeOscillatorIndicator(),
  () => new UlcerIndexIndicator(),
  () => new StochasticMomentumIndexIndicator(),
  () => new RelativeVolatilityIndexIndicator(),
  () => new TrendStrengthIndexIndicator(),
  () => new LinearRegressionSlopeIndicator(),
  () => new StandardErrorIndicator(),
  () => new AverageDayRangeIndicator(),
  () => new NetVolumeIndicator(),
  () => new StandardErrorBandsIndicator(),
  () => new GuppyMMAIndicator(),
  () => new MARibbonIndicator(),
  () => new AveragePriceIndicator(),
  () => new MedianPriceIndicator(),
  () => new TypicalPriceIndicator(),
  () => new MAChannelIndicator(),
  () => new HammingMAIndicator(),
  () => new MADoubleIndicator(),
  () => new MATripleIndicator(),
  () => new VolatilityIndexIndicator(),
  () => new AccumulativeSwingIndexIndicator(),
  () => new AdvanceDeclineIndicator(),
  () => new MajorityRuleIndicator(),
  () => new ChopZoneIndicator(),
  () => new SMIErgodicIndicator(),
  () => new PriceOscillatorIndicator(),
  () => new VolatilityOHLCIndicator(),
  () => new VolatilityZeroTrendIndicator(),
  () => new PsychologicalLineIndicator(),
  () => new NewPsychologicalLineIndicator(),
  () => new VolumeRatioIndicator(),
  () => new ABRatioIndicator(),
  () => new SonarIndicator(),
  () => new SigmaIndicator(),
  () => new VerticalHorizontalFilterIndicator(),
  () => new RSquaredIndicator(),
  () => new RandomWalkIndexIndicator(),
  () => new NegativeVolumeIndexIndicator(),
  () => new PositiveVolumeIndexIndicator(),
  () => new TrueRangeIndicator(),
  () => new IntradayIntensityIndicator(),
  () => new VolumeVsAverageIndicator(),
  () => new VolumeChangeIndicator(),
  () => new TradeValueIndicator(),
  () => new BinaryWaveIndicator(),
  () => new SmoothedROCIndicator(),
  () => new TimeSeriesForecastIndicator(),
  () => new WeightedCloseIndicator(),
  () => new DeMarkRangeIndicator(),
  () => new MARainbowIndicator(),
  () => new CandlePatternsIndicator(),
  () => new FairValueGapsIndicator(),
  () => new RSIDivergenceIndicator(),
  () => new SessionVolumeProfileIndicator(),
  () => new OrderBlocksIndicator(),
];
