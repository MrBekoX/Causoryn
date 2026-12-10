<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

$middleware = ['auth'];
Route::prefix('team')->middleware($middleware)->group(function () use ($middleware) {
    Route::get('/members', [UserController::class, 'index']);
});
