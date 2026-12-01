import { IsInt, IsUUID, Max, Min } from 'class-validator';
export class ReserveDto {
  @IsUUID('4') itemId!: string;
  @IsInt() @Min(1) @Max(10000) quantity!: number;
  @IsUUID('4') userId!: string;
}
