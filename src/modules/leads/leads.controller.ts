import { Controller, Get, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { LeadsService } from './leads.service';

@ApiTags('leads')
@Controller()
@RequireRole(ApiKeyRole.OPERATOR)
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  @Post('leads/import/preview')
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Preview and validate a lead CSV' })
  preview(@UploadedFile() file: Express.Multer.File) {
    return this.leadsService.preview(file?.buffer ?? Buffer.alloc(0));
  }

  @Post('leads/import')
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Import leads from CSV and persist import history' })
  import(@UploadedFile() file: Express.Multer.File) {
    return this.leadsService.importCsv(file?.buffer ?? Buffer.alloc(0), file?.originalname ?? 'upload.csv');
  }

  @Get('leads')
  listLeads() { return this.leadsService.listLeads(); }

  @Get('imports')
  listImports() { return this.leadsService.listBatches(); }

  @Get('imports/:id')
  getImport(@Param('id') id: string) { return this.leadsService.getBatch(id); }
}
