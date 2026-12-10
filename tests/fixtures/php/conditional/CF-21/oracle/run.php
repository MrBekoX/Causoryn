<?php
// the routes file of the request, run after another copy of three of the parents was declared; a route calls the method of the class it names, found by Reflection
require __DIR__ . '/other.php';
if (! class_exists('App\\Support\\BaseController')) {
    require __DIR__ . '/../request/app/Support/BaseController.php';
}
if (! trait_exists('App\\Support\\Greets')) {
    require __DIR__ . '/../request/app/Support/Greets.php';
}
foreach (['SolidBase', 'SolidGreets', 'InlineBase'] as $file) {
    require __DIR__ . '/../request/app/Support/' . $file . '.php';
}
spl_autoload_register(function ($class) {
    $file = __DIR__ . '/../request/app/Http/Controllers/' . basename(str_replace('\\', '/', $class)) . '.php';
    if (is_file($file)) {
        require $file;
    }
});
$routes = ['guarded' => ['GuardedController', 'index'], 'override' => ['OverrideController', 'index'], 'deep' => ['DeepController', 'index'], 'trait' => ['TraitController', 'show'], 'inline' => ['InlineController', 'index'], 'solid' => ['SolidController', 'index'], 'solid-trait' => ['SolidTraitController', 'show']];
foreach ($routes as $path => [$class, $method]) {
    $m = new ReflectionMethod('App\\Http\\Controllers\\' . $class, $method);
    echo str_pad('/' . $path, 13), (new ('App\\Http\\Controllers\\' . $class))->$method(), ' (declared in ', basename($m->getFileName()), ")\n";
}
