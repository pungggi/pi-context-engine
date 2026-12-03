namespace BonusApp.Bonus;

// Deliberately broken (test fixture): the second procedure has no closing
// parenthesis and its body is missing its `end`. tree-sitter recovers, so the
// intact object and the first procedure still produce chunks; the ERROR
// region has no chunk of its own and stays inside the object's chunk.
codeunit 50199 "Broken Calculator"
{
    procedure Intact()
    begin
        Message('still indexed');
    end;

    procedure Broken(
    begin
        Message('never closed

    trigger OnRun()
    begin
    end;
}
