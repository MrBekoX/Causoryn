<?php

use App\Http\Controllers\InvitationController;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return view('welcome');
});

require __DIR__.'/auth.php';

// Registration is by invitation only.
Route::get('register', [InvitationController::class, 'register'])->name('register');
