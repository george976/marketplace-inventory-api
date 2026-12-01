import { IsInt, IsUUID, Max, Min } from 'class-validator';
export class CheckoutDto {
  @IsUUID('4') reservationId!: string;
  // Integer minor currency units: 500 = USD 5.00 for a USD item.
  @IsInt() @Min(1) @Max(21474836470000) amount!: number;
}
