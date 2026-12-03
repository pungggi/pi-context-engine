namespace BonusApp.Bonus;

using Microsoft.Sales.Customer;

/// <summary>
/// Bonus header: the object a codeunit computes bonuses against.
/// Exercises fields, keys, a plain procedure and a table trigger.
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
        field(4; "Bonus %"; Decimal)
        {
            Caption = 'Bonus %';
            MinValue = 0;
            MaxValue = 100;
        }
    }

    keys
    {
        key(PK; "No.")
        {
            Clustered = true;
        }
        key(CustomerKey; "Customer No.")
        {
            SumIndexFields = Amount;
        }
    }

    procedure GetBonusAmount(): Decimal
    begin
        exit(Amount * "Bonus %" / 100);
    end;

    local procedure GetCustomer(): Record Customer
    var
        Customer: Record Customer;
    begin
        Customer.Get("Customer No.");
        exit(Customer);
    end;

    trigger OnInsert()
    begin
        if "No." = '' then
            Error('No. must be filled');
        TestField("Bonus %", 0);
    end;

    trigger OnDelete()
    begin
        Message(DeletingMsg);
    end;

    var
        DeletingMsg: Label 'Deleting a bonus header is not allowed.';
}
