<?php

namespace App\Providers;

use Illuminate\Support\Facades\Route;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        if (! config('features.reports')) {
            return;
        }

        Route::middleware('web')->group(base_path('routes/reports.php'));
    }
}
