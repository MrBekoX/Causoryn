<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

function adminRoutes(): void
{
    Route::get('/admin', [UserController::class, 'index']);
}
function unusedRoutes(): void
{
    Route::get('/unused', [UserController::class, 'show']);
}
adminRoutes();
