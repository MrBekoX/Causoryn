using Xunit;
namespace Calc.Tests;

public class VisibilityTests
{
    [Fact] public void PublicFact() { }
    [Fact] internal void InternalFact() { }
    [Fact] private void PrivateFact() { }
    [Fact] protected void ProtectedFact() { }
}
