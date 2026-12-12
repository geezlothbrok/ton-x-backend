import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccountsModule } from './accounts/accounts.module.js';
import { AdminAuthModule } from './admin-auth/admin-auth.module.js';
import { AdminCustomersModule } from './admin-customers/admin-customers.module.js';
import { AdminDriversModule } from './admin-drivers/admin-drivers.module.js';
import { AdminOverviewModule } from './admin-overview/overview.module.js';
import { AuditReadModule } from './audit/audit-read.module.js';
import { AuditModule } from './audit/audit.service.js';
import { AuthModule } from './auth/auth.module.js';
import { validateEnv } from './config/env.js';
import { CryptoModule } from './crypto/crypto.service.js';
import { CustomersModule } from './customers/customers.module.js';
import { DriversModule } from './drivers/drivers.module.js';
import { EmailDeliveryModule } from './email/email-delivery.module.js';
import { EmailModule } from './email/email.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.service.js';
import { StorageModule } from './storage/storage.module.js';
import { RedisModule } from './redis/redis.module.js';
import { SmsModule } from './sms/sms.module.js';
import { ApprovalsModule } from './approvals/approvals.module.js';
import { RegistrationModule } from './registration/registration.module.js';
import { RenewalsModule } from './renewals/renewals.module.js';
import { MapsModule } from './maps/maps.module.js';
import { PricingModule } from './pricing/pricing.module.js';
import { QuotesModule } from './quotes/quotes.module.js';
import { EligibilityModule } from './eligibility/eligibility.module.js';
import { PromosModule } from './promos/promos.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { DispatchModule } from './dispatch/dispatch.module.js';
import { TripsModule } from './trips/trips.module.js';
import { LiveModule } from './live/live.module.js';
import { MetricsModule } from './metrics/metrics.service.js';
import { MoneyModule } from './money/money.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { TrucksModule } from './trucks/trucks.module.js';
import { TeamModule } from './team/team.module.js';
import { ComplaintsModule } from './complaints/complaints.module.js';
import { CampaignsModule } from './campaigns/campaigns.module.js';
import { SupportModule } from './support/support.module.js';
import { DiscountsModule } from './discounts/discounts.service.js';
import { AdjustmentsModule } from './adjustments/adjustments.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { RoadRulesModule } from './road-rules/road-rules.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { ReceiptsModule } from './receipts/receipts.module.js';
import { RemindersModule } from './reminders/reminders.module.js';
import { RetentionModule } from './retention/retention.module.js';
import { TrackingModule } from './tracking/tracking.module.js';

/**
 * Root module. Each business domain (auth, users, vehicles, bookings, dispatch, trips, …)
 * becomes its own module under src/ and is imported here as it is built (Phase 3+).
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
    }),
    DatabaseModule,
    RedisModule,
    StorageModule,
    CryptoModule,
    RateLimitModule,
    SmsModule,
    EmailModule,
    AuditModule,
    // Global: bookings, quotes, customers and trip money changes use staff discounts.
    DiscountsModule,
    AccountsModule,
    HealthModule,
    AuthModule,
    AdminAuthModule,
    CustomersModule,
    DriversModule,
    AdminCustomersModule,
    AuditReadModule,
    TeamModule,
    TrucksModule,
    RegistrationModule,
    // Before ApprovalsModule: /admin/approvals/renewals must match before /admin/approvals/:id.
    RenewalsModule,
    ApprovalsModule,
    // Phase 4 (D-049)
    MapsModule,
    PricingModule,
    EligibilityModule,
    QuotesModule,
    PromosModule,
    BookingsModule,
    DispatchModule,
    TripsModule,
    LiveModule,
    MetricsModule,
    MoneyModule,
    NotificationsModule,
    ComplaintsModule,
    CampaignsModule,
    SupportModule,
    AdminDriversModule,
    AdminOverviewModule,
    // Money changes on trips (ARefund, D-029, D-032).
    AdjustmentsModule,
    // Road rules, reports and settings (D-037). Settings is global: dispatch, staff
    // discounts and driver fees read the owner's settings.
    RoadRulesModule,
    ReportsModule,
    SettingsModule,
    // The receiver's public tracking link (D-053 follow-up).
    TrackingModule,
    ReceiptsModule,
    // After ReceiptsModule, which it imports, so the API description keeps its order.
    EmailDeliveryModule,
    RemindersModule,
    RetentionModule,
  ],
})
export class AppModule {}
