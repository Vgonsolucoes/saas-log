import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { MarketplacesService } from './marketplaces.service';
import { OrderImportService } from './order-import.service';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

class FilterQuery {
  @IsOptional() @IsString() @MaxLength(40) marketplace?: string;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @IsUUID() connectionId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
}
class OrdersQuery extends FilterQuery {
  @IsOptional() @Matches(DAY) from?: string;
  @IsOptional() @Matches(DAY) to?: string;
  @IsOptional() @IsIn(['AWAITING_PAYMENT', 'IMPORTED', 'NEEDS_ATTENTION', 'CANCELLED', 'RETURNED', 'HISTORY']) status?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}
class ItemsQuery extends FilterQuery { @IsOptional() @IsIn(['NEW', 'LINKED', 'IGNORED', 'CONFIRM', 'DUPLICATE']) view?: string; }
class StockQuery extends FilterQuery { @IsOptional() @IsIn(['DIVERGENT', 'PENDING', 'ERROR', 'OK']) view?: string; }
class LinkDto { @IsUUID() productId: string; }
class LinkListingDto { @Type(() => Number) @IsInt() @Min(0) @Max(499) index: number; @IsString() @Length(1, 100) sku: string; @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) quantityFactor?: number; }
class FactorDto { @Type(() => Number) @IsInt() @Min(1) @Max(1000) quantityFactor: number; }
class ResolveDto { @IsString() @Length(3, 300) note: string; }
class SyncDto {
  @IsUUID() connectionId: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID(undefined, { each: true }) productIds?: string[];
}

@Controller('marketplaces')
export class MarketplacesController {
  constructor(private readonly svc: MarketplacesService, private readonly importer: OrderImportService) {}

  @Get('overview') @RequirePermissions('integrations.view')
  overview(@CurrentAuth() ctx: AuthContext, @Query() q: OrdersQuery) { return this.svc.overview(ctx, q); }

  @Get('orders') @RequirePermissions('integrations.view')
  orders(@CurrentAuth() ctx: AuthContext, @Query() q: OrdersQuery) { return this.svc.orders(ctx, q); }

  @Get('orders/:id') @RequirePermissions('integrations.view')
  order(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.order(ctx, id); }

  @Get('orders/:id/original') @RequirePermissions('integrations.view')
  original(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.original(ctx, id); }

  @Post('orders/:id/reprocess') @HttpCode(200) @RequirePermissions('integrations.manage')
  reprocess(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.reprocess(ctx, id); }

  @Post('orders/:id/resolve') @HttpCode(200) @RequirePermissions('integrations.manage')
  resolve(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDto) { return this.importer.resolve(ctx, id, dto.note); }

  @Post('orders/:id/link-listing') @HttpCode(200) @RequirePermissions('integrations.manage')
  linkListing(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LinkListingDto) { return this.svc.linkOrderItem(ctx, id, dto); }

  @Post('links/:id/factor') @HttpCode(200) @RequirePermissions('integrations.manage')
  linkFactor(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FactorDto) { return this.svc.setLinkFactor(ctx, id, dto.quantityFactor); }

  @Post('links/:id/remove') @HttpCode(200) @RequirePermissions('integrations.manage')
  removeLink(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.removeLink(ctx, id); }

  @Get('items') @RequirePermissions('integrations.view')
  items(@CurrentAuth() ctx: AuthContext, @Query() q: ItemsQuery) { return this.svc.items(ctx, q); }

  @Post('items/:id/link') @HttpCode(200) @RequirePermissions('integrations.manage')
  link(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LinkDto) { return this.svc.link(ctx, id, dto.productId); }

  @Post('items/:id/unlink') @HttpCode(200) @RequirePermissions('integrations.manage')
  unlink(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.unlink(ctx, id); }

  @Post('items/:id/ignore') @HttpCode(200) @RequirePermissions('integrations.manage')
  ignore(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.ignore(ctx, id, true); }

  @Post('items/:id/restore') @HttpCode(200) @RequirePermissions('integrations.manage')
  restore(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.ignore(ctx, id, false); }

  @Post('connections/:id/auto-link') @HttpCode(200) @RequirePermissions('integrations.manage')
  autoLink(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.autoLink(ctx, id); }

  @Post('connections/:id/scan') @HttpCode(200) @RequirePermissions('integrations.manage')
  scan(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.scan(ctx, id); }

  @Post('connections/:id/import') @HttpCode(200) @RequirePermissions('integrations.manage')
  importNow(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.importNow(ctx, id); }

  @Get('stock') @RequirePermissions('integrations.view')
  stock(@CurrentAuth() ctx: AuthContext, @Query() q: StockQuery) { return this.svc.stock(ctx, q); }

  @Post('stock/sync') @HttpCode(200) @RequirePermissions('integrations.manage')
  syncStock(@CurrentAuth() ctx: AuthContext, @Body() dto: SyncDto) { return this.svc.syncStock(ctx, dto.connectionId, dto.productIds); }
}
