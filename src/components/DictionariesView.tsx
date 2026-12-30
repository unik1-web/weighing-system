import { useState } from 'react';
import { DictionaryManager } from './DictionaryManager';
import { UserManagement } from './UserManagement';
import { DICTIONARY_LABELS, type DictionaryTable } from '@/lib/storage';
import { useAuth } from '@/hooks/useAuth';
import { Truck, User, Package, Building2, Users, ShieldCheck, BookOpen } from 'lucide-react';

const TABLES: DictionaryTable[] = ['vehicles', 'drivers', 'cargos', 'shippers', 'receivers', 'carriers'];

const ICONS: Record<DictionaryTable, typeof Truck> = {
  vehicles: Truck,
  drivers: User,
  cargos: Package,
  shippers: Building2,
  receivers: Building2,
  carriers: Users,
};

type DictionarySection = DictionaryTable | 'users';

export function DictionariesView() {
  const { isAdmin } = useAuth();
  const [active, setActive] = useState<DictionarySection>('vehicles');

  return (
    <div className="space-y-6">
      <div className="sticky top-16 z-20 -mx-1 bg-slate-100/95 px-1 py-2 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-slate-200 bg-white p-1.5 pl-3 shadow-sm">
          <div className="flex shrink-0 items-center gap-2 pr-1">
            <BookOpen size={20} className="text-blue-600" />
            <h2 className="text-lg font-bold text-slate-800 whitespace-nowrap">Справочники</h2>
          </div>
          <div className="h-6 w-px shrink-0 bg-slate-200" aria-hidden="true" />
          <nav
            className="flex min-w-0 flex-1 flex-nowrap gap-1 overflow-x-auto rounded-xl bg-slate-50 p-1"
            aria-label="Разделы справочников"
          >
            {TABLES.map((t) => {
              const Icon = ICONS[t];
              const selected = active === t;
              const label = DICTIONARY_LABELS[t];
              return (
                <button
                  key={t}
                  type="button"
                  title={label}
                  aria-label={label}
                  onClick={() => setActive(t)}
                  className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-semibold transition ${
                    selected ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-600 hover:bg-white hover:text-slate-800'
                  }`}
                >
                  <Icon size={16} className={selected ? 'text-white' : 'text-slate-400'} />
                  <span className="hidden xl:inline">{label}</span>
                </button>
              );
            })}
            {isAdmin && (
              <button
                type="button"
                title="Пользователи"
                aria-label="Пользователи"
                onClick={() => setActive('users')}
                className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-semibold transition ${
                  active === 'users' ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-600 hover:bg-white hover:text-slate-800'
                }`}
              >
                <ShieldCheck size={16} className={active === 'users' ? 'text-white' : 'text-slate-400'} />
                <span className="hidden xl:inline">Пользователи</span>
              </button>
            )}
          </nav>
        </div>
      </div>

      <div className="min-w-0">
        {active === 'users' ? <UserManagement /> : <DictionaryManager table={active} />}
      </div>
    </div>
  );
}
