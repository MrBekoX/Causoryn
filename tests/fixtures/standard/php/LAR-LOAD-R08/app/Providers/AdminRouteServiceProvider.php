<?php

namespace App\Providers;

use Illuminate\Foundation\Support\Providers\RouteServiceProvider;
use Illuminate\Support\Facades\Route;

class AdminRouteServiceProvider extends RouteServiceProvider
{
    public function boot(): void
    {
        if (config('admin.enabled')) {
            $this->routes(function () {
                Route::middleware('web')
                    ->prefix('admin')
                    ->group(base_path('routes/admin.php'));
            });
        }
    }
}
