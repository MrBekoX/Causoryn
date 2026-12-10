<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('a')->group(function () {
    Route::prefix('b')->get('/x', [UserController::class, 'index']);
});
