using Xunit;
namespace Calc.Tests;

internal class InternalTests
{
    [Fact] public void InInternalClass() { }
}

public class OuterTests
{
    [Fact] public void InOuter() { }
    public class PublicNested { [Fact] public void InPublicNested() { } }
    internal class InternalNested { [Fact] public void InInternalNested() { } }
}
