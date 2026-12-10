<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::domain('{account}.example.test')->group(function () {
    Route::get('/dashboard', [UserController::class, 'index']);
});
