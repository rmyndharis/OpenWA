import { ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator';
import { isSessionId } from './session-id';

@ValidatorConstraint({ name: 'isSessionId', async: false })
export class IsSessionIdConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return isSessionId(value);
  }
  defaultMessage(): string {
    return 'each allowedSessions entry must be a non-empty session id with no surrounding whitespace and no comma';
  }
}
