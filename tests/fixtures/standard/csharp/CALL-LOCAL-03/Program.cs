using System;
Greet("x");
Helper();
void Greet(string name) { Console.WriteLine(Build(name)); }
string Build(string n) { return "hi " + n; }
void Helper() { Greet("y"); }
