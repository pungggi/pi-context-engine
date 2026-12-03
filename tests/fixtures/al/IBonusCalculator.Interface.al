namespace BonusApp.Bonus;

using Microsoft.Sales.Customer;

/// <summary>
/// An interface: its procedures have no body. Codeunits implement it with
/// `implements`, which is how callers reach the implementation.
/// </summary>
interface IBonusCalculator
{
    procedure Calculate(Amount: Decimal): Decimal;

    procedure GetLabel(): Text[50];

    procedure SetSetup(Setup: Record "Bonus Header");
}
