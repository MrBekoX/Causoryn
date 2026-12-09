using Xunit;
namespace Calc.Tests;

public class BaseWithVirtual
{
    [Fact] public virtual void Overridable() { }
}

public class DerivedOverride : BaseWithVirtual
{
    [Fact] public override void Overridable() { }
}
