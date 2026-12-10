using NUnit.Framework;
namespace Calc.Tests;

public class VisibilityTests
{
    [Test] public void PublicTest() { }
    [Test] internal void InternalTest() { }
    [Test] private void PrivateTest() { }
}

internal class InternalFixture
{
    [Test] public void InInternalClass() { }
}
