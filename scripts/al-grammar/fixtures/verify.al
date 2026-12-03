namespace Pce.Verify;

using Microsoft.Sales.Customer;

/// <summary>
/// Smoke fixture for scripts/al-grammar/verify-al-wasm.mjs: every object kind
/// the chunker maps, written from public AL syntax only. Must parse with zero
/// ERROR nodes under the vendored grammar.
/// </summary>
table 50100 "Bonus Header"
{
    Caption = 'Bonus Header';
    DataClassification = CustomerContent;

    fields
    {
        field(1; "No."; Code[20])
        {
            Caption = 'No.';
            NotBlank = true;
        }
        field(2; "Customer No."; Code[20])
        {
            Caption = 'Customer No.';
            TableRelation = Customer."No.";
        }
        field(3; Amount; Decimal)
        {
            Caption = 'Amount';
        }
    }

    keys
    {
        key(PK; "No.")
        {
            Clustered = true;
        }
    }

    procedure GetAmount(): Decimal
    begin
        exit(Amount);
    end;

    trigger OnInsert()
    begin
        if "No." = '' then
            Error('No. must be filled');
    end;
}

interface "IBonusCalculator"
{
    procedure Calculate(Amount: Decimal): Decimal;

    procedure GetLabel(): Text[50];
}

codeunit 50101 "Bonus Calculator" implements IBonusCalculator
{
    var
        BonusSetup: Record "Bonus Header";

    trigger OnRun()
    begin
        Calculate(0);
    end;

    procedure Calculate(Amount: Decimal): Decimal
    begin
        exit(Amount * GetFactor());
    end;

    procedure GetLabel(): Text[50]
    begin
        exit('Bonus');
    end;

    local procedure GetFactor(): Decimal
    var
        Factor: Decimal;
    begin
        Factor := 1;
        exit(Factor);
    end;
}

pageextension 50102 "Customer Card Bonus" extends "Customer Card"
{
    layout
    {
        addlast(Content)
        {
            field(Amount; Rec.Amount)
            {
                ApplicationArea = All;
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

                trigger OnAction()
                begin
                    Codeunit.Run(Codeunit::"Bonus Calculator");
                end;
            }
        }
    }
}

enum 50103 "Bonus Kind" implements IBonusCalculator
{
    Extensible = true;

    value(0; None)
    {
        Caption = 'None';
    }
    value(1; Percentage)
    {
        Caption = 'Percentage';
    }
}
