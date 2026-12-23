import { buildMessage, ValidateBy, type ValidationOptions } from 'class-validator';

/**
 * class-validator's ArrayUnique, comparing the entries through a Set: the same constraint name, message and verdict
 * for any list a JSON body carries.
 */
export function ArrayUnique(validationOptions?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'arrayUnique',
      validator: {
        validate: (value: unknown): boolean => Array.isArray(value) && new Set(value).size === value.length,
        defaultMessage: buildMessage(
          eachPrefix => `${eachPrefix}All $property's elements must be unique`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
