using NUnit.Framework;
namespace Calc.Tests;

[TestFixture]
public class BaseTests { [Test] public void Shared() { } }

[TestFixture]
public class DerivedTests : BaseTests { [Test] public void Extra() { } }
