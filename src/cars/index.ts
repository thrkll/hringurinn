/** All selectable cars, in menu order. One file per car, all with the CarSpec fields. */
import { polo } from './polo.ts';
import { suzuki } from './suzuki.ts';
import { volvo } from './volvo.ts';
import { duster } from './duster.ts';
import { tesla } from './tesla.ts';
import { pajero } from './pajero.ts';

export const carSpecs = { polo, suzuki, volvo, duster, tesla, pajero };
export type { CarSpec, Drivetrain } from './types.ts';
