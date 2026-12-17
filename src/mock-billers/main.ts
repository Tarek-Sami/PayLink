import {
  createAquaCoMockApp,
  createDefaultMockFaultState,
  createElectroCoMockApp,
  createTopUpNetMockApp,
} from './mock-biller-servers';

const electroPort = Number(process.env.ELECTROCO_MOCK_PORT ?? 4001);
const aquaPort = Number(process.env.AQUACO_MOCK_PORT ?? 4002);
const topUpPort = Number(process.env.TOPUPNET_MOCK_PORT ?? 4003);

const electroSecret =
  process.env.ELECTROCO_V2_SECRET ?? 'dev-electroco-v2-secret';
const topUpSecret =
  process.env.TOPUPNET_CALLBACK_SECRET ?? 'dev-topupnet-callback-secret';

const state = createDefaultMockFaultState();
const { app: electroApp } = createElectroCoMockApp(electroSecret, state);
const { app: aquaApp } = createAquaCoMockApp(state);
const { app: topUpApp } = createTopUpNetMockApp(topUpSecret, state);

electroApp.listen(electroPort, '0.0.0.0', () => {
  console.log(`ElectroCo mock server listening on 0.0.0.0:${electroPort}`);
});
aquaApp.listen(aquaPort, '0.0.0.0', () => {
  console.log(`AquaCo mock server listening on 0.0.0.0:${aquaPort}`);
});
topUpApp.listen(topUpPort, '0.0.0.0', () => {
  console.log(`TopUpNet mock server listening on 0.0.0.0:${topUpPort}`);
});
