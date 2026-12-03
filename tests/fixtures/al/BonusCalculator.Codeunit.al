namespace BonusApp.Bonus;

using Microsoft.Sales.Customer;

/// <summary>
/// A codeunit with a trigger, a local procedure, a function with a return
/// type and an interface implementation.
/// </summary>
codeunit 50101 "Bonus Calculator" implements IBonusCalculator
{
    Permissions = tabledata "Bonus Header" = rimd;

    var
        BonusSetup: Record "Bonus Header";
        CalculationFailed: Boolean;

    trigger OnRun()
    begin
        Calculate(0);
    end;

    /// <summary>
    /// Computes the bonus for an amount using the setup percentage.
    /// </summary>
    procedure Calculate(Amount: Decimal): Decimal
    var
        Factor: Decimal;
    begin
        Factor := GetFactor();
        if Factor = 0 then
            Error(NoFactorErr);
        exit(Amount * Factor);
    end;

    procedure GetLabel(): Text[50]
    begin
        exit(StrSubstNo(LabelTxt, BonusSetup."Bonus %"));
    end;

    local procedure GetFactor(): Decimal
    begin
        if BonusSetup."Bonus %" = 0 then
            exit(DefaultFactor);
        exit(BonusSetup."Bonus %" / 100);
    end;

    procedure SetSetup(Setup: Record "Bonus Header")
    begin
        BonusSetup := Setup;
        CalculationFailed := false;
    end;

    var
        NoFactorErr: Label 'No bonus factor configured';
        LabelTxt: Label 'Bonus %1';
        DefaultFactor: Decimal;
}
