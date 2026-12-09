<?php
// the attribute loader of the framework reads the class prefix and the Route attribute of every method that ReflectionClass::getMethods() lists, the inherited ones too
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/Kernel.php';
foreach (['GuardedBase', 'GuardedTrait', 'SolidBase', 'Middle', 'GuardedChild', 'OwnChild', 'DeepChild', 'TraitChild', 'IncludedChild', 'SolidChild'] as $name) {
    require_once __DIR__ . '/../request/src/Controller/' . $name . '.php';
}
foreach (['GuardedChild', 'OwnChild', 'DeepChild', 'TraitChild', 'IncludedChild', 'SolidChild'] as $name) {
    $class = new ReflectionClass('App\\Controller\\' . $name);
    $prefix = $class->getAttributes()[0]->getArguments()[0];
    foreach ($class->getMethods() as $method) {
        foreach ($method->getAttributes() as $attribute) {
            echo str_pad($prefix . $attribute->getArguments()[0], 22), $name, '::', $method->getName(), ' (method declared in ', basename($method->getFileName()), ")\n";
        }
    }
}
