using NUnit.Framework;
namespace Calc.Tests;

public class BaseVirtual { [Test] public virtual void Overridable() { } }
public class DerivedOverride : BaseVirtual { [Test] public override void Overridable() { } }
