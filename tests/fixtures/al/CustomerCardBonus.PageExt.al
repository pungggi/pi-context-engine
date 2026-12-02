namespace BonusApp.Bonus;

/// <summary>
/// A page extension: layout additions, an action with a trigger.
/// </summary>
pageextension 50102 "Customer Card Bonus" extends "Customer Card"
{
    layout
    {
        addlast(Content)
        {
            field(BonusAmount; Rec."Bonus Amount")
            {
                ApplicationArea = All;
                Caption = 'Bonus Amount';
                ToolTip = 'Specifies the bonus calculated for the customer.';
            }
        }
    }

    actions
    {
        addlast(Processing)
        {
            action(CalculateBonus)
            {
                ApplicationArea = All;
                Caption = 'Calculate Bonus';
                Image = Calculate;

                trigger OnAction()
                var
                    BonusCalculator: Codeunit "Bonus Calculator";
                begin
                    BonusCalculator.Calculate(Rec."Bonus Amount");
                end;
            }
        }
    }
}
