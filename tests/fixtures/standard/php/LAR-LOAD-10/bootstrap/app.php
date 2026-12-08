<?php

use Illuminate\Foundation\Application;
use Illuminate\Support\Facades\Route;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        then: function () {
            Route::prefix('api')
                ->middleware('api')
                ->namespace('App\\Http\\Controllers')
                ->group(base_path('routes/api.php'));
        },
    )
    ->create();
