import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { TeamService } from './team.service.js';
import { Returns } from '../common/api-schema.js';
import { staffList, staffMember } from './team.views.js';

const role = z.enum(['owner', 'dispatcher', 'support', 'finance']);
const inviteBody = z.object({ fullName: z.string().max(80), email: z.string().max(254), role });
const accessBody = z.object({ role, permissions: z.array(z.string().max(60)).max(100) });
const idParam = new ZodPipe(z.uuid());

/** Admin Team (ATeam): staff, invites, access and turning accounts off. */
@ApiTags('admin team')
@Controller({ path: 'admin/team', version: '1' })
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get()
  @RequirePermission('team.view')
  @ApiOperation({ summary: 'Staff: active first, then invited, then turned off' })
  @Returns(staffList)
  list(): Promise<z.infer<typeof staffList>> {
    return this.team.list();
  }

  @Get(':id')
  @RequirePermission('team.view')
  @ApiOperation({ summary: 'One staff member' })
  @Returns(staffMember)
  member(@Param('id', idParam) id: string): Promise<z.infer<typeof staffMember>> {
    return this.team.member(id);
  }

  @Post('invites')
  @RequirePermission('team.manage')
  @ApiOperation({ summary: 'Invite someone; they get an email with a 7-day link' })
  @ApiBody({ schema: apiSchema(inviteBody) })
  @ApiResponse({ status: 403, description: '`BEYOND_OWN`: the role has access you do not' })
  @ApiResponse({ status: 409, description: '`EMAIL_TAKEN`' })
  @ApiResponse({ status: 422, description: '`MISSING`' })
  @Returns(staffMember, 201)
  invite(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(inviteBody)) body: z.infer<typeof inviteBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof staffMember>> {
    return this.team.invite(auth.staff, body, client);
  }

  @Put(':id/permissions')
  @RequirePermission('team.manage')
  @ApiOperation({ summary: 'Change what someone can see and do' })
  @ApiBody({ schema: apiSchema(accessBody) })
  @ApiResponse({ status: 403, description: '`BEYOND_OWN`' })
  @ApiResponse({ status: 409, description: '`OWN_ACCESS`, `LAST_FULL_ACCESS`' })
  @Returns(staffMember)
  setAccess(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(accessBody)) body: z.infer<typeof accessBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof staffMember>> {
    return this.team.setAccess(auth.staff, id, body, client);
  }

  @Post(':id/turn-off')
  @HttpCode(200)
  @RequirePermission('team.manage')
  @ApiOperation({ summary: 'Turn an account off (signs them out), or cancel an invite' })
  @ApiResponse({ status: 409, description: '`OWN_ACCESS`, `LAST_FULL_ACCESS`' })
  @Returns(staffMember)
  turnOff(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof staffMember>> {
    return this.team.setOff(auth.staff, id, true, client);
  }

  @Post(':id/turn-on')
  @HttpCode(200)
  @RequirePermission('team.manage')
  @ApiOperation({ summary: 'Turn an account back on' })
  @ApiResponse({ status: 409, description: '`OWN_ACCESS`, `INVITE_PENDING`' })
  @Returns(staffMember)
  turnOn(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof staffMember>> {
    return this.team.setOff(auth.staff, id, false, client);
  }
}
